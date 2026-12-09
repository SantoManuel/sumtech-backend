import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { NetworkAccessEntity } from '../../network/entities/network-access.entity';
import { NetworkNodeEntity } from '../../network/entities/network-node.entity';
import { RouterOsClientResolverService } from '../../network/services/routeros-client-resolver.service';
import { OnuEntity } from '../entities/onu.entity';
import { OnuInternetStatus } from '../ports/onu-wan.types';

/**
 * Responde "¿esta ONU obtuvo IP de Internet?" -- pregunta que la OLT (OMCI/TR-069)
 * no puede contestar, porque la autenticación PPPoE y la asignación de IP real
 * ocurren únicamente en el MikroTik (ver Plan de implementación 2026-12-08:
 * la vista de la ONU no podía confirmar el Internet).
 *
 * Reutiliza el mismo cliente RouterOS que PppManagementService.getAccessSession
 * (findActiveSessionByName / findPppSecretByName) -- cero código nuevo a nivel
 * de RouterOS -- pero resuelve nodo y usuario de forma distinta: el nodo
 * siempre es el MikroTik asociado a la OLT (onu.olt.viaNodeId, propiedad de
 * la topología, no del contrato), y el usuario sale del contrato si existe,
 * o si no, del último aplicado por OnuWanProvisioningService (wanPppoeUsername)
 * -- así una ONU sin contrato vinculado (brownfield, prueba) también puede
 * consultarse.
 */
@Injectable()
export class OnuInternetStatusService {
  private readonly logger = new Logger(OnuInternetStatusService.name);

  constructor(
    @InjectRepository(NetworkAccessEntity) private readonly accesses: Repository<NetworkAccessEntity>,
    @InjectRepository(NetworkNodeEntity) private readonly nodes: Repository<NetworkNodeEntity>,
    private readonly clientResolver: RouterOsClientResolverService,
  ) {}

  async getStatus(onu: OnuEntity): Promise<OnuInternetStatus> {
    const nodeId = onu.olt?.viaNodeId;
    if (!nodeId) {
      return { isConnected: false, reason: 'La OLT de esta ONU no está conectada vía un nodo MikroTik.' };
    }

    const access = onu.contractId ? await this.accesses.findOneBy({ contractId: onu.contractId }) : null;
    const username = access?.username || onu.serviceConfig?.wanPppoeUsername || undefined;
    if (!username) {
      return {
        isConnected: false,
        reason: 'No hay un usuario PPPoE conocido para esta ONU. Configura la WAN en modo PPPoE primero.',
      };
    }

    const node = await this.nodes.findOneBy({ id: nodeId });
    if (!node) {
      return { isConnected: false, username, reason: 'El nodo MikroTik asociado a la OLT ya no existe.' };
    }

    try {
      const client = await this.clientResolver.resolveClient(node);
      const [active, secret] = await Promise.all([
        client.findActiveSessionByName(username),
        client.findPppSecretByName(username).catch(() => null),
      ]);

      if (!active) {
        return {
          isConnected: false,
          username,
          nodeName: node.name,
          secretFound: secret ? true : false,
          secretDisabled: secret?.disabled,
          reason: secret?.disabled
            ? 'Sin sesión — la cuenta PPPoE está deshabilitada en el MikroTik.'
            : secret
            ? 'Sin sesión activa en el MikroTik.'
            : 'El usuario no tiene un secret PPPoE configurado en el MikroTik.',
        };
      }

      return {
        isConnected: true,
        username: active.name,
        ipAddress: active.address,
        callerId: active.callerId,
        uptime: active.uptime,
        service: active.service,
        nodeName: node.name,
        secretFound: secret ? true : false,
        secretDisabled: secret?.disabled,
      };
    } catch (err: any) {
      this.logger.warn(`Error consultando estado de Internet de la ONU "${onu.serialNumber}": ${err.message}`);
      return {
        isConnected: false,
        username,
        nodeName: node.name,
        reason: 'No se pudo consultar el router MikroTik en este momento.',
      };
    }
  }
}
