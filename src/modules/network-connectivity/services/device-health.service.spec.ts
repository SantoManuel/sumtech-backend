import { Test, TestingModule } from '@nestjs/testing';
import { DeviceHealthService } from './device-health.service';
import { ReachabilityResolver } from './reachability-resolver.service';
import { RouterOsRestTransport } from '../transports/routeros-rest.transport';
import { RouterOsBinaryTransport } from '../transports/routeros-binary.transport';
import { RouterOsSshTransport } from '../transports/routeros-ssh.transport';
import { DeviceOperationLogger } from './device-operation-logger.service';
import { TenantContextService } from '../../../common/tenancy/tenant-context.service';
import { TenantIteratorService } from '../../../common/tenancy/tenant-iterator.service';
import { NetErrorCode } from '../enums/net-error-code.enum';
import { NetworkNodeEntity } from '../../network/entities/network-node.entity';

describe('DeviceHealthService', () => {
  let service: DeviceHealthService;
  let nodeRepo: any;
  let reachabilityResolver: any;
  let restTransport: any;
  let binaryTransport: any;
  let sshTransport: any;
  let operationLogger: any;
  let tenantIterator: any;

  function makeNode(overrides: Partial<NetworkNodeEntity> = {}): NetworkNodeEntity {
    return {
      id: 'node-1',
      name: 'OLT_Tabara_Abajo',
      isActive: true,
      transportType: 'ROUTEROS_API',
      apiUser: 'admin',
      apiPasswordEnc: undefined,
      ...overrides,
    } as NetworkNodeEntity;
  }

  beforeEach(async () => {
    nodeRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn((entity: any) => Promise.resolve(entity)),
    };
    reachabilityResolver = {
      resolveEndpoint: jest.fn().mockResolvedValue({ host: '10.10.0.1', port: 8728, useHttps: false, resolvedVia: 'WIREGUARD' }),
    };
    restTransport = { getSystemResource: jest.fn() };
    binaryTransport = { getSystemResource: jest.fn() };
    sshTransport = { getSystemResource: jest.fn() };
    operationLogger = { logEvent: jest.fn().mockResolvedValue(undefined) };
    tenantIterator = {
      runForEachActiveTenant: jest.fn((_label: string, fn: (t: any) => Promise<void>) => fn({ slug: 'tenant-test' })),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceHealthService,
        {
          provide: TenantContextService,
          useValue: { getDataSource: jest.fn().mockReturnValue({ getRepository: jest.fn().mockReturnValue(nodeRepo) }) },
        },
        { provide: TenantIteratorService, useValue: tenantIterator },
        { provide: ReachabilityResolver, useValue: reachabilityResolver },
        { provide: RouterOsRestTransport, useValue: restTransport },
        { provide: RouterOsBinaryTransport, useValue: binaryTransport },
        { provide: RouterOsSshTransport, useValue: sshTransport },
        { provide: DeviceOperationLogger, useValue: operationLogger },
      ],
    }).compile();

    service = module.get<DeviceHealthService>(DeviceHealthService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('handleScheduledHealthChecks', () => {
    it('busca nodos activos SIN filtrar por provisioningMode -- bug real confirmado (2026-12-03): provisioningMode solo rige cómo se aprovisionan los secrets PPPoE de clientes, no si el nodo tiene credenciales de API para monitoreo (ver VpnTunnelsService.createTunnel, que crea nodos con credenciales completas y provisioningMode "MANUAL"); filtrar por ese campo dejaba nodos completamente configurados sin volver a revisarse nunca, congelando errores viejos en lastErrorCode/lastErrorMessage', async () => {
      await service.handleScheduledHealthChecks();

      expect(nodeRepo.find).toHaveBeenCalledWith({ where: { isActive: true } });
      const whereArg = nodeRepo.find.mock.calls[0][0].where;
      expect(whereArg).not.toHaveProperty('provisioningMode');
    });

    it('itera todos los tenants activos y ejecuta el chequeo de salud para cada nodo devuelto', async () => {
      const nodeA = makeNode({ id: 'node-a' });
      const nodeB = makeNode({ id: 'node-b' });
      nodeRepo.find.mockResolvedValue([nodeA, nodeB]);
      nodeRepo.findOne.mockImplementation(({ where: { id } }: any) => Promise.resolve(id === 'node-a' ? nodeA : nodeB));
      binaryTransport.getSystemResource.mockResolvedValue({ cpuLoad: 5, uptimeSeconds: 100 });

      await service.handleScheduledHealthChecks();

      expect(tenantIterator.runForEachActiveTenant).toHaveBeenCalledWith('device-health-check', expect.any(Function));
      expect(binaryTransport.getSystemResource).toHaveBeenCalledTimes(2);
    });

    it('sin nodos activos, no intenta ningún chequeo', async () => {
      nodeRepo.find.mockResolvedValue([]);
      await service.handleScheduledHealthChecks();
      expect(binaryTransport.getSystemResource).not.toHaveBeenCalled();
      expect(restTransport.getSystemResource).not.toHaveBeenCalled();
      expect(sshTransport.getSystemResource).not.toHaveBeenCalled();
    });
  });

  describe('checkNodeHealth', () => {
    it('nodo inexistente -> lanza error', async () => {
      nodeRepo.findOne.mockResolvedValue(null);
      await expect(service.checkNodeHealth('no-existe')).rejects.toThrow('Nodo no encontrado');
    });

    it('éxito: actualiza métricas, limpia el error previo y registra el evento', async () => {
      const node = makeNode({ lastErrorCode: 'NET_UNKNOWN', lastErrorMessage: 'Timed out after 5 seconds', status: 'UNREACHABLE' } as any);
      nodeRepo.findOne.mockResolvedValue(node);
      binaryTransport.getSystemResource.mockResolvedValue({
        cpuLoad: 12,
        freeMemoryBytes: 1000,
        totalMemoryBytes: 2000,
        uptimeSeconds: 500,
        version: '7.15',
      });

      const result = await service.checkNodeHealth(node.id);

      expect(result.success).toBe(true);
      expect(result.node.status).toBe('ACTIVE');
      expect(result.node.lastErrorCode).toBeUndefined();
      expect(result.node.lastErrorMessage).toBeUndefined();
      expect(result.node.cpuUsage).toBe(12);
      expect(operationLogger.logEvent).toHaveBeenCalledWith(expect.objectContaining({ status: 'SUCCESS' }));
    });

    it('fallo de conexión: clasifica el error y lo persiste en lastErrorCode/lastErrorMessage', async () => {
      const node = makeNode();
      nodeRepo.findOne.mockResolvedValue(node);
      binaryTransport.getSystemResource.mockRejectedValue(new Error('Timed out after 5 seconds'));

      const result = await service.checkNodeHealth(node.id);

      expect(result.success).toBe(false);
      expect(result.node.status).toBe('UNREACHABLE');
      // Mismo bug de clasificación corregido en device-error-classifier.util.ts:
      // este mensaje exacto de node-routeros ahora sí se traduce a NET_TIMEOUT.
      expect(result.node.lastErrorCode).toBe(NetErrorCode.NET_TIMEOUT);
      expect(result.node.lastErrorMessage).toBe('Tiempo de espera agotado al comunicarse con el equipo.');
      expect(operationLogger.logEvent).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILURE', errorCode: NetErrorCode.NET_TIMEOUT }));
    });

    it('fallo de autenticación: marca el nodo como ERROR_AUTH en vez de UNREACHABLE', async () => {
      const node = makeNode();
      nodeRepo.findOne.mockResolvedValue(node);
      binaryTransport.getSystemResource.mockRejectedValue(new Error('invalid user or password'));

      const result = await service.checkNodeHealth(node.id);

      expect(result.node.status).toBe('ERROR_AUTH');
      expect(result.node.lastErrorCode).toBe(NetErrorCode.NET_AUTH_INVALID);
    });
  });
});
