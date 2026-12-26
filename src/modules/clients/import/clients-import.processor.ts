import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { In, Repository } from 'typeorm';
import { Job } from 'bullmq';
import * as bcrypt from 'bcrypt';
import { ClientImportBatchEntity, LocationMappingTarget, NetworkMappingTarget } from '../entities/client-import-batch.entity';
import { ClientImportRowErrorEntity } from '../entities/client-import-row-error.entity';
import { ClientLegacyBillingSnapshotEntity } from '../entities/client-legacy-billing-snapshot.entity';
import { ClientEntity } from '../entities/client.entity';
import { AddressEntity } from '../entities/address.entity';
import { ContractEntity } from '../entities/contract.entity';
import { PlanEntity } from '../../plans/entities/plan.entity';
import { SectorEntity } from '../../geography/entities/sector.entity';
import { MunicipalityEntity } from '../../geography/entities/municipality.entity';
import { InvoiceEntity } from '../../invoicing/entities/invoice.entity';
import { OPEN_INVOICE_STATUSES } from '../../invoicing/invoice-status.util';
import { UserEntity } from '../../users/entities/user.entity';
import { RoleEntity } from '../../users/entities/role.entity';
import { Role } from '../../../common/enums/role.enum';
import { generateRandomPassword } from '../clients.service';
import { MinioStorageService } from '../../storage/minio-storage.service';
import { NetworkNodeEntity } from '../../network/entities/network-node.entity';
import { NetworkProvisioningService } from '../../network/network-provisioning.service';
import { parseLegacyClientFile } from './legacy-client-parser';
import { LegacyClientRow } from './legacy-client-row.types';
import {
  buildLocationKey,
  buildNetworkNodeKey,
  ClassifiedLegacyPlan,
  classifyLegacyPlan,
  inferDocType,
  mapConnectionStatus,
  mapEstadoToContractStatus,
  matchPlanByName,
  normalizeDocNumber,
  parseDiaCorte,
  parseGpsCoordinates,
  parseInstallDate,
  parsePagosResumen,
  parsePlanPrecio,
  parseSaldo,
  parseUltimaFacturaPagada,
} from './legacy-field-mappers';
import { CLIENTS_IMPORT_QUEUE } from './clients-import.service';
import { buildCredentialsReportCsv, ImportedClientCredentials } from './credentials-report';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { TenantConnectionManagerService } from '../../../common/tenancy/tenant-connection-manager.service';

const CHUNK_SIZE = 300;
const SALDO_INICIAL_CONCEPT = 'Saldo Inicial (Migración Sistema Anterior)';
/**
 * El export legacy no trae columna de email, pero UserEntity.email es
 * UNIQUE — no se puede crear 3000 cuentas con email:''. Se genera uno
 * sintético por cliente, nunca visible/usado: el login del portal es por
 * username (cédula normalizada), no por este correo (ver AuthService).
 */
const SYNTHETIC_EMAIL_DOMAIN = 'clientes.sumtech.local';

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

type RowOutcome = 'created' | 'updated';

/**
 * Resultado de resolveSector(): ya no es siempre un SectorEntity concreto —
 * cuando el archivo no traía Barrio/Localidad y la Ciudad no apuntaba
 * directo a un Sector existente, se resuelve solo con el municipio/
 * provincia conocidos (sectorId queda sin definir, nunca se inventa un
 * nombre de barrio). Ver ClientsImportService.autoResolveLocations().
 */
interface ResolvedAddressLocation {
  sectorId?: string;
  municipalityId: string;
  provinceId?: string;
}

/**
 * Worker de BullMQ (concurrency 1: procesa un batch a la vez, secuencial por
 * lotes de CHUNK_SIZE filas — evita saturar Postgres con 20,000+ inserts
 * simultáneos). Una fila que falla se registra en client_import_row_errors y
 * NO aborta el resto del batch. No hay transacción por fila: si el contrato
 * falla después de guardar cliente+dirección, esos dos sí quedan creados (un
 * cliente sin contrato ya es un estado válido en el sistema — ver "Sin
 * Contrato" en el listado de clientes) y la fila igual se reporta como error
 * para que el admin revise el contrato manualmente.
 */
@Processor(CLIENTS_IMPORT_QUEUE, { concurrency: 1 })
export class ClientsImportProcessor extends WorkerHost {
  private readonly logger = new Logger(ClientsImportProcessor.name);

  constructor(
    @InjectRepository(ClientImportBatchEntity)
    private readonly batchRepository: Repository<ClientImportBatchEntity>,
    @InjectRepository(ClientImportRowErrorEntity)
    private readonly rowErrorRepository: Repository<ClientImportRowErrorEntity>,
    @InjectRepository(ClientLegacyBillingSnapshotEntity)
    private readonly legacySnapshotRepository: Repository<ClientLegacyBillingSnapshotEntity>,
    @InjectRepository(ClientEntity)
    private readonly clientRepository: Repository<ClientEntity>,
    @InjectRepository(AddressEntity)
    private readonly addressRepository: Repository<AddressEntity>,
    @InjectRepository(ContractEntity)
    private readonly contractRepository: Repository<ContractEntity>,
    @InjectRepository(PlanEntity)
    private readonly planRepository: Repository<PlanEntity>,
    @InjectRepository(SectorEntity)
    private readonly sectorRepository: Repository<SectorEntity>,
    @InjectRepository(MunicipalityEntity)
    private readonly municipalityRepository: Repository<MunicipalityEntity>,
    @InjectRepository(InvoiceEntity)
    private readonly invoiceRepository: Repository<InvoiceEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectRepository(RoleEntity)
    private readonly roleRepository: Repository<RoleEntity>,
    @InjectRepository(NetworkNodeEntity)
    private readonly networkNodeRepository: Repository<NetworkNodeEntity>,
    private readonly networkProvisioningService: NetworkProvisioningService,
    private readonly minioStorage: MinioStorageService,
    private readonly tenantContext: TenantContextService,
    private readonly connectionManager: TenantConnectionManagerService,
  ) {
    super();
  }

  /**
   * BullMQ ejecuta este worker en su propio ciclo async, sin el contexto de
   * AsyncLocalStorage del request que encoló el job (ClientsImportService.confirm())
   * — cualquier repositorio inyectado aquí es un Proxy que necesita un tenant
   * activo para resolver la DataSource real (ver TenantContextService). Por
   * eso el trabajo real vive en processInTenantContext() y este método solo
   * resuelve el tenant desde job.data.tenantSlug y abre el contexto.
   */
  async process(job: Job<{ batchId: string; tenantSlug: string }>): Promise<void> {
    if (!job.data.tenantSlug) {
      throw new Error(`Job de importación ${job.id} no trae tenantSlug — no se puede resolver la DB del tenant.`);
    }

    const tenant = await this.connectionManager.resolveTenantBySlug(job.data.tenantSlug);
    if (!tenant) {
      throw new Error(`Tenant '${job.data.tenantSlug}' no existe (job ${job.id}).`);
    }

    const dataSource = await this.connectionManager.getDataSourceForTenant(tenant);

    await this.tenantContext.run({ tenantId: tenant.id, slug: tenant.slug, dataSource }, () =>
      this.processInTenantContext(job),
    );
  }

  private async processInTenantContext(job: Job<{ batchId: string; tenantSlug: string }>): Promise<void> {
    const batch = await this.batchRepository.findOneBy({ id: job.data.batchId });
    if (!batch) {
      this.logger.error(`Batch ${job.data.batchId} no encontrado; se descarta el job.`);
      return;
    }

    try {
      batch.status = 'PROCESSING';
      await this.batchRepository.save(batch);

      const buffer = await this.minioStorage.getObjectBuffer(batch.minioObjectKey);
      const { rows } = await parseLegacyClientFile(buffer, batch.originalFilename);

      const clientsByNormalizedDoc = await this.buildClientLookup();
      // Catálogo completo de planes: además de la búsqueda exacta por
      // velocidad+precio (planCache), sirve para matchPlanByName() cuando el
      // texto legado no trae velocidad explícita (ej. "PYME Basico 2800.00").
      const existingPlans = await this.planRepository.find({ where: { isActive: true } });
      const planCache = new Map<string, PlanEntity>();
      const sectorCache = new Map<string, ResolvedAddressLocation>();
      const nodeCache = new Map<string, NetworkNodeEntity>();
      const credentialsCollected: ImportedClientCredentials[] = [];

      let processedRows = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let errorCount = 0;

      for (const chunk of chunkArray(rows, CHUNK_SIZE)) {
        for (const row of chunk) {
          try {
            const outcome = await this.processRow(
              row,
              batch,
              clientsByNormalizedDoc,
              existingPlans,
              planCache,
              sectorCache,
              nodeCache,
              credentialsCollected,
            );
            if (outcome === 'created') createdCount++;
            else updatedCount++;
          } catch (error: any) {
            errorCount++;
            await this.rowErrorRepository.save(
              this.rowErrorRepository.create({
                batchId: batch.id,
                rowNumber: row.rowNumber,
                rawData: row as any,
                errorMessage: error?.message || 'Error desconocido procesando la fila.',
              }),
            );
          }
          processedRows++;
        }

        batch.processedRows = processedRows;
        batch.createdCount = createdCount;
        batch.updatedCount = updatedCount;
        batch.errorCount = errorCount;
        await this.batchRepository.save(batch);
        await job.updateProgress(rows.length > 0 ? Math.round((processedRows / rows.length) * 100) : 100);
      }

      if (credentialsCollected.length > 0) {
        const reportBuffer = buildCredentialsReportCsv(credentialsCollected);
        batch.credentialsReportObjectKey = await this.minioStorage.uploadBuffer(
          reportBuffer,
          `credenciales_${batch.id}.csv`,
          'client-import-credentials',
          'text/csv',
        );
      }

      batch.status = 'DONE';
      batch.completedAt = new Date();
      await this.batchRepository.save(batch);
    } catch (error: any) {
      batch.status = 'FAILED';
      batch.failureReason = error?.message || 'Error desconocido procesando el batch.';
      batch.completedAt = new Date();
      await this.batchRepository.save(batch);
      throw error;
    }
  }

  private async buildClientLookup(): Promise<Map<string, ClientEntity>> {
    const clients = await this.clientRepository.find();
    const map = new Map<string, ClientEntity>();
    for (const client of clients) {
      map.set(normalizeDocNumber(client.docNumber), client);
    }
    return map;
  }

  private async processRow(
    row: LegacyClientRow,
    batch: ClientImportBatchEntity,
    clientsByNormalizedDoc: Map<string, ClientEntity>,
    existingPlans: PlanEntity[],
    planCache: Map<string, PlanEntity>,
    sectorCache: Map<string, ResolvedAddressLocation>,
    nodeCache: Map<string, NetworkNodeEntity>,
    credentialsCollected: ImportedClientCredentials[],
  ): Promise<RowOutcome> {
    if (!row.nombre.trim()) throw new Error('Falta el nombre del cliente.');
    if (!row.docNumber.trim()) throw new Error('Falta el número de documento.');

    const normalizedDoc = normalizeDocNumber(row.docNumber);
    const { docType } = inferDocType(row.docNumber);

    const locationKey = buildLocationKey(row.barrio, row.ciudadMunicipio);
    const resolvedLocation = locationKey === '||' ? undefined : await this.resolveSector(locationKey, batch.locationMapping, sectorCache);

    let client = clientsByNormalizedDoc.get(normalizedDoc);
    const isNew = !client;

    if (!client) {
      client = this.clientRepository.create({
        clientType: 'FISICA',
        name: row.nombre.trim(),
        docType,
        docNumber: row.docNumber.trim(),
        email: '',
        phone: row.telefono.trim(),
        isActive: true,
      });
    } else {
      client.name = row.nombre.trim() || client.name;
      client.phone = row.telefono.trim() || client.phone;
    }
    client = await this.clientRepository.save(client);
    clientsByNormalizedDoc.set(normalizedDoc, client);

    // Todo cliente debe poder entrar al Portal de Autoservicio — incluye a
    // los ya existentes que se actualizan en este import, si por alguna
    // razón no tenían cuenta digital todavía. ensureDigitalAccount() es un
    // no-op (devuelve null) si client.userId ya está seteado. Las
    // credenciales nuevas se acumulan para el reporte descargable del batch
    // — no hay un admin imprimiendo el contrato de cada uno en el momento.
    const newCredentials = await this.ensureDigitalAccount(client);
    if (newCredentials) {
      credentialsCollected.push({
        name: client.name,
        docNumber: client.docNumber,
        username: newCredentials.username,
        password: newCredentials.password,
      });
    }

    let address = await this.addressRepository.findOne({ where: { clientId: client.id, isPrimary: true } });
    if (!address) {
      address = this.addressRepository.create({ clientId: client.id, isPrimary: true, street: '', sector: '', municipality: '', city: '' });
    }
    address.street = row.direccion.trim() || address.street;
    address.sector = row.barrio.trim() || address.sector;
    address.municipality = row.ciudadMunicipio.trim() || address.municipality;
    address.city = address.municipality;
    if (resolvedLocation) {
      address.sectorId = resolvedLocation.sectorId;
      address.municipalityId = resolvedLocation.municipalityId;
      address.provinceId = resolvedLocation.provinceId;
    }
    const gps = parseGpsCoordinates(row.coordenadas);
    if (gps) {
      address.gpsLatitude = gps.lat;
      address.gpsLongitude = gps.lng;
    }
    address = await this.addressRepository.save(address);

    // "20.0 Mbps 850.00" se parsea directo, usando "Plan Precio" como precio
    // autoritativo cuando viene; "SERVICIO IPTV"/"COMBO .../Solo Cable" (sin
    // "Mbps" en el texto) se resuelven con "Plan Precio" como único precio
    // posible; "PYME Basico 2800.00" (tiers empresariales legados sin
    // velocidad ni Plan Precio en ESTA fila) se resuelve por nombre+precio
    // contra el catálogo — ver classifyLegacyPlan()/matchPlanByName().
    const parsedPlan = this.resolveParsedPlan(row, existingPlans);
    if (parsedPlan) {
      const plan = await this.resolvePlan(parsedPlan, planCache);
      const { status } = mapEstadoToContractStatus(row.estado);
      const startDate = parseInstallDate(row.fechaInstalacion) || new Date().toISOString().slice(0, 10);
      // "Día de Corte" legacy es el día del mes del ciclo de facturación del
      // cliente (confirmado contra datos reales, no una fecha de suspensión
      // literal) — alimenta billingDay solo al CREAR el contrato, nunca al
      // actualizar uno ya existente (mismo criterio que planId/status).
      const diaCorte = parseDiaCorte(row.diaCorte);

      let contract = await this.contractRepository.findOne({ where: { clientId: client.id }, order: { createdAt: 'DESC' } });
      if (!contract || contract.status === 'TERMINATED') {
        contract = this.contractRepository.create({
          contractNumber: `CTR-IMP-${batch.id.slice(0, 8)}-${row.rowNumber}`,
          clientId: client.id,
          planId: plan.id,
          addressId: address.id,
          startDate,
          billingDay: diaCorte.dayOfMonth ?? 15,
          status,
        });
      } else {
        contract.planId = plan.id;
        contract.addressId = address.id;
        contract.status = status;
      }
      await this.contractRepository.save(contract);

      const saldo = parseSaldo(row.saldo);
      if (saldo > 0) {
        const existingSaldoInvoice = await this.invoiceRepository.findOne({
          where: { clientId: client.id, concept: SALDO_INICIAL_CONCEPT, status: In(OPEN_INVOICE_STATUSES) },
        });
        if (!existingSaldoInvoice) {
          await this.invoiceRepository.save(
            this.invoiceRepository.create({
              clientId: client.id,
              status: 'PENDING_PAYMENT',
              subtotal: saldo,
              itbisTotal: 0,
              cdtAmount: 0,
              iscAmount: 0, // saldo migrado de un sistema anterior, no es un servicio nuevo facturable
              grandTotal: saldo,
              concept: SALDO_INICIAL_CONCEPT,
            }),
          );
        }
      }

      await this.upsertLegacyBillingSnapshot(contract.id, batch.id, row, diaCorte, saldo);

      // Vincula el PPPoE/IP/nodo YA configurado en el equipo real — NUNCA
      // ejecuta ningún comando en el MikroTik/OLT, solo guarda en la base de
      // datos (NetworkProvisioningService.importLegacyAccess hace upsert
      // puro por contractId). Se salta por completo si la fila no trae
      // ningún dato de red (archivo sin esas columnas, o fila vacía en ellas).
      const hasNetworkData = [row.router, row.usuario, row.servicio, row.ip].some((v) => (v || '').trim());
      if (hasNetworkData) {
        const node = await this.resolveNetworkNode(row.router, batch.networkMapping, nodeCache);
        await this.networkProvisioningService.importLegacyAccess(contract.id, {
          nodeId: node?.id,
          username: row.usuario?.trim() || undefined,
          serviceAlias: row.servicio?.trim() || undefined,
          ipAddress: row.ip?.trim() || undefined,
          connectionStatus: mapConnectionStatus(row.estado),
        });
      }
    }

    return isNew ? 'created' : 'updated';
  }

  /**
   * Crea la cuenta digital del Portal de Autoservicio (rol CLIENTE, username
   * = cédula normalizada, password aleatoria de 6 caracteres) — mismo
   * mecanismo que ClientsService.create() usa para el alta manual (RF-35).
   * No-op si el cliente ya tiene userId. Devuelve las credenciales SOLO
   * cuando de verdad se acaba de crear un UserEntity nuevo con esa
   * contraseña — si ya existía uno (username/email en colisión de un run
   * anterior), esa contraseña generada nunca se aplicó y reportarla sería
   * mentirle al admin sobre cuál es la contraseña real.
   */
  private async ensureDigitalAccount(client: ClientEntity): Promise<{ username: string; password: string } | null> {
    if (client.userId) return null;

    const initialPlainPassword = generateRandomPassword(6);
    const passwordHash = await bcrypt.hash(initialPlainPassword, 10);

    let clientRole = await this.roleRepository.findOneBy({ name: Role.CLIENTE });
    if (!clientRole) {
      clientRole = await this.roleRepository.save(
        this.roleRepository.create({
          name: Role.CLIENTE,
          description: 'Portal de Autoservicio y Autogestión del Cliente',
        }),
      );
    }

    const digitalUsername = normalizeDocNumber(client.docNumber).toLowerCase() || `usr_${Date.now()}`;
    const digitalEmail = client.email?.trim() ? client.email.toLowerCase() : `${digitalUsername}@${SYNTHETIC_EMAIL_DOMAIN}`;

    let digitalUser = await this.userRepository.findOne({
      where: [{ username: digitalUsername }, { email: digitalEmail }],
    });
    let createdNewUser = false;
    if (!digitalUser) {
      digitalUser = await this.userRepository.save(
        this.userRepository.create({
          username: digitalUsername,
          email: digitalEmail,
          passwordHash,
          isActive: true,
          roles: [clientRole],
        }),
      );
      createdNewUser = true;
    }

    client.userId = digitalUser.id;
    await this.clientRepository.save(client);

    return createdNewUser ? { username: digitalUsername, password: initialPlainPassword } : null;
  }

  /**
   * Resuelve la ubicación de una fila contra el mapeo ya confirmado. Puede
   * devolver un sector concreto, o solo el municipio/provincia cuando el
   * archivo no traía Barrio/Localidad y la Ciudad no apuntaba directo a un
   * Sector existente (ver LocationMappingTarget.municipalityId y
   * ClientsImportService.autoResolveLocations()) — nunca se inventa un
   * nombre de barrio que el archivo no trajo.
   */
  private async resolveSector(
    locationKey: string,
    locationMapping: Record<string, LocationMappingTarget>,
    sectorCache: Map<string, ResolvedAddressLocation>,
  ): Promise<ResolvedAddressLocation> {
    const cached = sectorCache.get(locationKey);
    if (cached) return cached;

    const target = locationMapping[locationKey];
    if (!target) {
      throw new Error(`Ubicación "${locationKey}" no tiene mapeo resuelto.`);
    }

    let resolved: ResolvedAddressLocation;
    if (target.sectorId) {
      const sector = await this.sectorRepository.findOne({ where: { id: target.sectorId }, relations: ['municipality'] });
      if (!sector) throw new Error(`Sector mapeado ${target.sectorId} ya no existe.`);
      resolved = { sectorId: sector.id, municipalityId: sector.municipalityId, provinceId: sector.municipality?.provinceId };
    } else if (target.createNew) {
      const existing = await this.sectorRepository.findOne({
        where: { name: target.createNew.name, municipalityId: target.createNew.municipalityId },
        relations: ['municipality'],
      });
      const sector =
        existing ||
        (await this.sectorRepository.save(
          this.sectorRepository.create({
            name: target.createNew.name,
            municipalityId: target.createNew.municipalityId,
            isActive: true,
          }),
        ));
      const municipality = sector.municipality || (await this.municipalityRepository.findOneBy({ id: sector.municipalityId }));
      resolved = { sectorId: sector.id, municipalityId: sector.municipalityId, provinceId: municipality?.provinceId };
    } else if (target.municipalityId) {
      const municipality = await this.municipalityRepository.findOneBy({ id: target.municipalityId });
      if (!municipality) throw new Error(`Municipio mapeado ${target.municipalityId} ya no existe.`);
      resolved = { municipalityId: municipality.id, provinceId: municipality.provinceId };
    } else {
      throw new Error(`Mapeo inválido para "${locationKey}".`);
    }

    sectorCache.set(locationKey, resolved);
    return resolved;
  }

  /**
   * Resuelve el nodo de red (MikroTik/OLT) contra el mapeo ya confirmado por
   * el admin (ver ClientsImportService.submitNetworkMapping()) — nunca
   * adivina ni crea un nodo "a ciegas" fuera de ese mapeo explícito, igual
   * que resolveSector() con las ubicaciones. "createNew" se usa poco en la
   * práctica (un nodo representa un equipo físico real que normalmente YA
   * está dado de alta en Sumtech); lo más común es emparejar por nodeId.
   */
  private async resolveNetworkNode(
    rawRouter: string,
    networkMapping: Record<string, NetworkMappingTarget>,
    nodeCache: Map<string, NetworkNodeEntity>,
  ): Promise<NetworkNodeEntity | undefined> {
    const router = (rawRouter || '').trim();
    if (!router) return undefined;

    const key = buildNetworkNodeKey(router);
    const cached = nodeCache.get(key);
    if (cached) return cached;

    const target = networkMapping[key];
    if (!target) {
      throw new Error(`Nodo de red "${router}" no tiene mapeo resuelto.`);
    }

    let node: NetworkNodeEntity | null;
    if (target.nodeId) {
      node = await this.networkNodeRepository.findOneBy({ id: target.nodeId });
      if (!node) throw new Error(`Nodo de red mapeado ${target.nodeId} ya no existe.`);
    } else if (target.createNew) {
      node =
        (await this.networkNodeRepository.findOneBy({ name: target.createNew.name })) ||
        (await this.networkNodeRepository.save(
          this.networkNodeRepository.create({ name: target.createNew.name, zoneId: target.createNew.zoneId }),
        ));
    } else {
      throw new Error(`Mapeo de red inválido para "${router}".`);
    }

    nodeCache.set(key, node);
    return node;
  }

  /**
   * "20.0 Mbps 850.00" y "SERVICIO IPTV"/"COMBO .../Solo Cable" se resuelven
   * vía classifyLegacyPlan() (usa "Plan Precio" como respaldo/autoritativo,
   * ver legacy-field-mappers.ts). Los tiers empresariales legados sin
   * velocidad NI "Plan Precio" en esta fila (ej. "PYME Basico 2800.00") se
   * buscan por nombre+precio exactos contra el catálogo ya existente — si no
   * hay match único, la fila queda sin contrato en vez de inventar un plan.
   */
  private resolveParsedPlan(row: LegacyClientRow, existingPlans: PlanEntity[]): ClassifiedLegacyPlan | null {
    const planPrecio = parsePlanPrecio(row.planPrecio);
    const classified = classifyLegacyPlan(row.planInternet, planPrecio);
    if (classified) return classified;

    const namedMatch = matchPlanByName(row.planInternet, existingPlans);
    return namedMatch
      ? {
          speedMbps: namedMatch.speedMbps,
          monthlyPrice: Number(namedMatch.monthlyPrice),
          serviceType: namedMatch.serviceType,
          name: namedMatch.name,
        }
      : null;
  }

  private async resolvePlan(parsed: ClassifiedLegacyPlan, planCache: Map<string, PlanEntity>): Promise<PlanEntity> {
    const cacheKey = `${parsed.speedMbps}|${parsed.monthlyPrice}|${parsed.serviceType}`;
    const cached = planCache.get(cacheKey);
    if (cached) return cached;

    let plan = await this.planRepository.findOne({
      where: { speedMbps: parsed.speedMbps, monthlyPrice: parsed.monthlyPrice as any, serviceType: parsed.serviceType },
    });
    if (!plan) {
      // El ISC a telecomunicaciones (Ley 253-12) es 0% en INTERNET puro y
      // 10% en TV/DUAL — mismo default que PlansService.create(), replicado
      // aquí para no acoplar el import a ese servicio.
      const iscRate = parsed.serviceType === 'INTERNET' ? 0 : 0.1;
      plan = await this.planRepository.save(
        this.planRepository.create({
          name: parsed.name,
          serviceType: parsed.serviceType,
          speedMbps: parsed.speedMbps,
          tvChannelsCount: 0,
          monthlyPrice: parsed.monthlyPrice,
          itbisRate: 0.18,
          cdtRate: 0.02,
          iscRate,
          isFeatured: false,
          isActive: true,
        }),
      );
    }
    planCache.set(cacheKey, plan);
    return plan;
  }

  /**
   * Snapshot de solo lectura del historial de facturación del sistema
   * anterior (Estado Facturas / Día de Corte / Pagos Pendientes-Realizados /
   * Última Factura Pagada / Descuento) — 1 por contrato, nunca participa en
   * la lógica de facturación en vivo. "Descuento" vive aquí, no en
   * ContractEntity: se aplica al momento de cobrar (POS), no es un atributo
   * del plan/contrato (Decisión A del plan de importación).
   */
  private async upsertLegacyBillingSnapshot(
    contractId: string,
    importBatchId: string,
    row: LegacyClientRow,
    diaCorte: { raw: string; fullDate: string | null },
    saldo: number,
  ): Promise<void> {
    const pendientes = parsePagosResumen(row.pagosPendientes);
    const realizados = parsePagosResumen(row.pagosRealizados);
    const ultimaFactura = parseUltimaFacturaPagada(row.ultimaFacturaPagada);

    const snapshotData = {
      contractId,
      importBatchId,
      estadoFacturasRaw: (row.estadoFacturas || '').trim() || null,
      diaCorteRaw: diaCorte.raw || null,
      diaCorteFecha: diaCorte.fullDate,
      pagosPendientesCount: pendientes.count,
      pagosPendientesAmount: pendientes.amount,
      pagosRealizadosCount: realizados.count,
      pagosRealizadosAmount: realizados.amount,
      ultimaFacturaPagadaNumero: ultimaFactura.numero,
      ultimaFacturaPagadaFecha: ultimaFactura.fecha,
      saldoOriginal: saldo,
      descuentoOriginal: parseSaldo(row.descuento),
    };

    const existing = await this.legacySnapshotRepository.findOneBy({ contractId });
    const snapshot = existing ? Object.assign(existing, snapshotData) : this.legacySnapshotRepository.create(snapshotData);
    await this.legacySnapshotRepository.save(snapshot);
  }
}
