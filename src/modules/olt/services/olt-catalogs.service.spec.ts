import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { OltCatalogsService } from './olt-catalogs.service';
import { VlanEntity } from '../entities/vlan.entity';
import { OltInterfaceEntity } from '../entities/olt-interface.entity';
import { OltInterfaceVlanEntity } from '../entities/olt-interface-vlan.entity';
import { OltSpeedProfileEntity } from '../entities/olt-speed-profile.entity';
import { OnuTypeEntity } from '../entities/onu-type.entity';
import { OnuEntity } from '../entities/onu.entity';
import { Tr069NetworkEntity } from '../entities/tr069-network.entity';
import { OltEntity } from '../entities/olt.entity';
import { OltDriverRegistry } from '../drivers/olt-driver.registry';
import { OltConnectionResolverService } from './olt-connection-resolver.service';
import { UnknownOltVendorError } from '../ports/olt-driver.port';

import { PlanEntity } from '../../plans/entities/plan.entity';
import { encryptCredential } from '../../network-connectivity/utils/crypto.util';

describe('OltCatalogsService', () => {
  let service: OltCatalogsService;
  let vlanRepo: any;
  let ifaceRepo: any;
  let ifaceVlanRepo: any;
  let tr069Repo: any;
  let speedProfileRepo: any;
  let onuTypeRepo: any;
  let onuRepo: any;
  let planRepo: any;
  let driverRegistry: any;
  let oltRepo: any;
  let connectionResolver: any;

  beforeEach(async () => {
    vlanRepo = {
      find: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => dto),
      save: jest.fn((dto) => Promise.resolve({ id: 'vlan-1', ...dto })),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    ifaceVlanRepo = {
      count: jest.fn(),
      findOneBy: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((dto) => dto),
      save: jest.fn((dto) => Promise.resolve(dto)),
      createQueryBuilder: jest.fn(),
    };
    tr069Repo = {
      count: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn((dto) => dto),
      save: jest.fn((dto) => Promise.resolve(dto)),
      delete: jest.fn(),
    };
    speedProfileRepo = {
      find: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => ({ id: 'prof-new', ...dto })),
      save: jest.fn((dto) => Promise.resolve(dto)),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    onuTypeRepo = {
      find: jest.fn(),
      findOneBy: jest.fn(),
      create: jest.fn((dto) => ({ id: 'onu-type-new', ...dto })),
      save: jest.fn((dto) => Promise.resolve(dto)),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    onuRepo = {
      count: jest.fn(),
    };
    planRepo = {
      count: jest.fn(),
    };
    ifaceRepo = {
      findOne: jest.fn(),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };
    oltRepo = {
      findOneBy: jest.fn(),
    };
    driverRegistry = {
      resolve: jest.fn().mockReturnValue({
        configureVlanOnInterface: jest.fn().mockResolvedValue({ ok: true }),
        setInterfaceAdminState: jest.fn().mockResolvedValue({ ok: true }),
        ensureTcontProfile: jest.fn().mockResolvedValue({ ok: true }),
      }),
    };
    // Por defecto se comporta como una OLT DIRECT (host/port tal cual) --
    // las pruebas de VIA_MIKROTIK lo sobreescriben explícitamente para
    // probar que el servicio usa lo que devuelve el resolver, no los
    // campos crudos de la OLT (ver olt-connection-resolver.service.ts).
    connectionResolver = {
      resolve: jest.fn((olt: any) =>
        Promise.resolve({ host: olt.host, port: olt.port, username: olt.username, password: 'decrypted-password' }),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OltCatalogsService,
        { provide: getRepositoryToken(VlanEntity), useValue: vlanRepo },
        { provide: getRepositoryToken(OltInterfaceEntity), useValue: ifaceRepo },
        { provide: getRepositoryToken(OltInterfaceVlanEntity), useValue: ifaceVlanRepo },
        { provide: getRepositoryToken(OltSpeedProfileEntity), useValue: speedProfileRepo },
        { provide: getRepositoryToken(OnuTypeEntity), useValue: onuTypeRepo },
        { provide: getRepositoryToken(OnuEntity), useValue: onuRepo },
        { provide: getRepositoryToken(Tr069NetworkEntity), useValue: tr069Repo },
        { provide: getRepositoryToken(OltEntity), useValue: oltRepo },
        { provide: getRepositoryToken(PlanEntity), useValue: planRepo },
        { provide: OltDriverRegistry, useValue: driverRegistry },
        { provide: OltConnectionResolverService, useValue: connectionResolver },
      ],
    }).compile();

    service = module.get<OltCatalogsService>(OltCatalogsService);
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('createVlan', () => {
    it('crea la VLAN si el vlanId no existe previamente', async () => {
      vlanRepo.findOneBy.mockResolvedValue(null);

      const res = await service.createVlan({ vlanId: 100, name: 'VLAN-Internet', type: 'INTERNET' });

      expect(res.vlanId).toBe(100);
      expect(vlanRepo.save).toHaveBeenCalled();
    });

    it('lanza BadRequestException si el vlanId ya existe', async () => {
      vlanRepo.findOneBy.mockResolvedValue({ id: 'v1', vlanId: 100, name: 'Existente' });

      await expect(service.createVlan({ vlanId: 100, name: 'Duplicada' })).rejects.toThrow(BadRequestException);
    });
  });

  describe('deleteVlan (RF-OLT-011)', () => {
    it('prohíbe el borrado si la VLAN está asignada a interfaces de OLT', async () => {
      ifaceVlanRepo.count.mockResolvedValue(3);

      await expect(service.deleteVlan('vlan-1')).rejects.toThrow(
        /No se puede eliminar la VLAN: está asignada a 3 interfaces/,
      );
    });

    it('prohíbe el borrado si la VLAN está asociada a una red TR-069', async () => {
      ifaceVlanRepo.count.mockResolvedValue(0);
      tr069Repo.count.mockResolvedValue(1);

      await expect(service.deleteVlan('vlan-1')).rejects.toThrow(/vinculada a una red TR-069/);
    });

    it('elimina la VLAN si no tiene dependencias', async () => {
      ifaceVlanRepo.count.mockResolvedValue(0);
      tr069Repo.count.mockResolvedValue(0);

      const res = await service.deleteVlan('vlan-1');

      expect(res.success).toBe(true);
      expect(vlanRepo.delete).toHaveBeenCalledWith('vlan-1');
    });
  });

  describe('getVlansForOlt -- VLANs REALES de una OLT puntual, no el catálogo global (bug real confirmado 2026-10-30: OnuAuthorizeModal mostraba VLANs de otras OLTs/nodos)', () => {
    const makeQueryBuilder = (rows: any[]) => ({
      innerJoin: jest.fn().mockReturnThis(),
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(rows),
    });

    it('lanza NotFoundException si la OLT no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(null);
      await expect(service.getVlansForOlt('olt-x')).rejects.toThrow(NotFoundException);
    });

    it('devuelve solo las VLANs asignadas a interfaces de esta OLT, ordenadas por número de VLAN', async () => {
      oltRepo.findOneBy.mockResolvedValue({ id: 'olt-1', name: 'OLT_Tabara_Abajo' });
      const qb = makeQueryBuilder([
        { vlan: { id: 'v-400', vlanId: 400, name: 'VLAN 400' } },
        { vlan: { id: 'v-46', vlanId: 46, name: 'VLAN 46' } },
      ]);
      ifaceVlanRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getVlansForOlt('olt-1');

      expect(qb.where).toHaveBeenCalledWith('iface.oltId = :oltId', { oltId: 'olt-1' });
      expect(result.map((v: any) => v.vlanId)).toEqual([46, 400]);
    });

    it('deduplica cuando la misma VLAN está asignada a varias interfaces de la misma OLT', async () => {
      oltRepo.findOneBy.mockResolvedValue({ id: 'olt-1', name: 'OLT_Tabara_Abajo' });
      const qb = makeQueryBuilder([
        { vlan: { id: 'v-1', vlanId: 1, name: 'VLAN 1' } },
        { vlan: { id: 'v-1', vlanId: 1, name: 'VLAN 1' } },
      ]);
      ifaceVlanRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getVlansForOlt('olt-1');

      expect(result).toHaveLength(1);
    });
  });

  describe('getTr069NetworksForOlt -- Redes TR-069 REALES de una OLT puntual (mismo bug real confirmado 2026-10-30 que getVlansForOlt): OnuAuthorizeModal mostraba Redes TR-069 de otras OLTs/laboratorios', () => {
    it('solo devuelve redes TR-069 cuya VLAN está asignada a interfaces de esta OLT', async () => {
      oltRepo.findOneBy.mockResolvedValue({ id: 'olt-1', name: 'OLT_Tabara_Abajo' });
      ifaceVlanRepo.createQueryBuilder.mockReturnValue({
        innerJoin: jest.fn().mockReturnThis(),
        innerJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([{ vlan: { id: 'vlan-4069', vlanId: 4069 } }]),
      });
      tr069Repo.find.mockResolvedValue([
        { id: 'net-tabara', name: 'RedTR-069', vlanId: 'vlan-4069' },
        { id: 'net-otra-olt', name: 'Red TR-069 Lab Azua_2', vlanId: 'vlan-100-otra-olt' },
      ]);

      const result = await service.getTr069NetworksForOlt('olt-1');

      expect(result).toEqual([
        { id: 'net-tabara', name: 'RedTR-069', vlanId: 'vlan-4069', hasAcsPassword: false, hasConnReqPassword: false },
      ]);
    });
  });

  describe('findAllTr069Networks / revealTr069Credentials -- nunca exponer el blob cifrado al navegador', () => {
    it('findAllTr069Networks nunca incluye acsPasswordEnc/connReqPasswordEnc y sí incluye hasAcsPassword/hasConnReqPassword', async () => {
      tr069Repo.find.mockResolvedValue([
        { id: 'net-1', name: 'Red Azua', acsUsername: 'soltcpe', acsPasswordEnc: 'enc:abc', connReqPasswordEnc: undefined },
      ]);

      const result = await service.findAllTr069Networks();

      expect(result).toEqual([
        { id: 'net-1', name: 'Red Azua', acsUsername: 'soltcpe', hasAcsPassword: true, hasConnReqPassword: false },
      ]);
      expect(result[0]).not.toHaveProperty('acsPasswordEnc');
      expect(result[0]).not.toHaveProperty('connReqPasswordEnc');
    });

    it('revealTr069Credentials descifra la contraseña guardada bajo demanda', async () => {
      tr069Repo.findOne.mockResolvedValue({
        id: 'net-1',
        acsUsername: 'soltcpe',
        acsPasswordEnc: encryptCredential('FiEpcY4srQj6'),
      });

      const result = await service.revealTr069Credentials('net-1');

      expect(result).toEqual({ acsUsername: 'soltcpe', acsPassword: 'FiEpcY4srQj6' });
    });

    it('revealTr069Credentials no inventa una contraseña si no hay ninguna guardada', async () => {
      tr069Repo.findOne.mockResolvedValue({ id: 'net-1', acsUsername: 'soltcpe', acsPasswordEnc: null });

      const result = await service.revealTr069Credentials('net-1');

      expect(result).toEqual({ acsUsername: 'soltcpe', acsPassword: undefined });
    });
  });

  describe('createTr069Network / updateTr069Network', () => {
    it('cifra acsPassword/connReqPassword antes de guardar y nunca los persiste en texto plano', async () => {
      await service.createTr069Network({
        name: 'Red Lab HiOSO',
        cidr: '10.15.160.0/22',
        gateway: '10.15.160.1',
        acsUrl: 'http://66.94.107.219:7547',
        acsUsername: 'acs-admin',
        acsPassword: 'plaintext-secret',
      } as any);

      expect(tr069Repo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Red Lab HiOSO',
          acsUrl: 'http://66.94.107.219:7547',
          acsPasswordEnc: expect.any(String),
        }),
      );
      const saved = tr069Repo.save.mock.calls[0][0];
      expect(saved.acsPasswordEnc).not.toBe('plaintext-secret');
      expect(saved.acsPassword).toBeUndefined();
    });

    it('createTr069Network no falla si no se provee password (campos opcionales)', async () => {
      await service.createTr069Network({
        name: 'Red Lab HiOSO',
        cidr: '10.15.160.0/22',
        gateway: '10.15.160.1',
        acsUrl: 'http://66.94.107.219:7547',
      } as any);

      const saved = tr069Repo.save.mock.calls[0][0];
      expect(saved.acsPasswordEnc).toBeUndefined();
    });

    it('updateTr069Network actualiza campos y re-cifra solo si se envía un password nuevo', async () => {
      tr069Repo.findOne.mockResolvedValue({
        id: 'tr069-1',
        name: 'Red Vieja',
        acsUrl: 'http://old:7547',
        acsPasswordEnc: 'old-enc-value',
      });

      await service.updateTr069Network('tr069-1', { acsUrl: 'http://66.94.107.219:7547' } as any);

      const saved = tr069Repo.save.mock.calls[0][0];
      expect(saved.acsUrl).toBe('http://66.94.107.219:7547');
      expect(saved.acsPasswordEnc).toBe('old-enc-value'); // no se tocó, no se envió password nuevo
    });

    it('updateTr069Network lanza NotFoundException si la red no existe', async () => {
      tr069Repo.findOne.mockResolvedValue(null);
      await expect(service.updateTr069Network('nope', {} as any)).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteTr069Network', () => {
    it('elimina la red TR-069 existente', async () => {
      tr069Repo.findOne.mockResolvedValue({ id: 'tr069-1', name: 'Red Lab HiOSO' });

      const res = await service.deleteTr069Network('tr069-1');

      expect(res.success).toBe(true);
      expect(tr069Repo.delete).toHaveBeenCalledWith('tr069-1');
    });

    it('lanza NotFoundException si la red no existe', async () => {
      tr069Repo.findOne.mockResolvedValue(null);
      await expect(service.deleteTr069Network('nope')).rejects.toThrow(NotFoundException);
    });
  });

  describe('SpeedProfiles CRUD (RF-OLT-008)', () => {
    it('crea un perfil de velocidad OLT con T-CONT por defecto si no se especifica', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue(null);

      const res = await service.createSpeedProfile({
        code: 'OLT-30M',
        name: 'Perfil OLT 30 Mbps Simétrico',
        downKbps: 30720,
        upKbps: 30720,
      });

      expect(res.code).toBe('OLT-30M');
      expect(res.vendorTcontProfile).toBe('TCONT-30M');
      expect(res.vendorTrafficProfile).toBe('TRAFFIC-30M');
      expect(speedProfileRepo.save).toHaveBeenCalled();
    });

    it('rechaza la creación si el código de perfil OLT ya existe', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue({ id: 'p1', code: 'OLT-30M' });

      await expect(
        service.createSpeedProfile({
          code: 'OLT-30M',
          name: 'Duplicado',
          downKbps: 30720,
          upKbps: 30720,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('actualiza un perfil OLT existente', async () => {
      const existing = {
        id: 'p1',
        code: 'OLT-30M',
        name: 'Original',
        downKbps: 30720,
        upKbps: 30720,
        vendorTcontProfile: 'TCONT-30M',
        vendorTrafficProfile: 'TRAFFIC-30M',
        isActive: true,
      };
      speedProfileRepo.findOneBy.mockResolvedValue(existing);

      const res = await service.updateSpeedProfile('p1', {
        name: 'Actualizado',
        downKbps: 40960,
      });

      expect(res.name).toBe('Actualizado');
      expect(res.downKbps).toBe(40960);
      expect(speedProfileRepo.save).toHaveBeenCalled();
    });

    it('prohíbe eliminar un perfil OLT si está asignado a planes comerciales', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue({ id: 'p1', name: 'Perfil 50M' });
      planRepo.count.mockResolvedValue(2);

      await expect(service.deleteSpeedProfile('p1')).rejects.toThrow(
        /No se puede eliminar el perfil OLT.*asignado a 2 plan\(es\)/,
      );
    });

    it('elimina un perfil OLT si no tiene planes comerciales vinculados', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue({ id: 'p1', name: 'Perfil Libre' });
      planRepo.count.mockResolvedValue(0);

      const res = await service.deleteSpeedProfile('p1');

      expect(res.success).toBe(true);
      expect(speedProfileRepo.delete).toHaveBeenCalledWith('p1');
    });
  });

  describe('scanRealSpeedProfiles / importDiscoveredSpeedProfile (descubrimiento brownfield, confirmado en vivo contra OLT_Tabara_Abajo)', () => {
    const mockOlt = { id: 'olt-1', vendor: 'ZTE', host: '10.0.0.10', port: 23, username: 'admin', passwordEnc: 'enc' };

    it('distingue los perfiles TCONT ya rastreados de los reales-pero-desconocidos', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      speedProfileRepo.find.mockResolvedValue([{ id: 'p1', vendorTcontProfile: 'SMARTOLT-100M-UP' }]);
      const getTcontProfiles = jest.fn().mockResolvedValue([
        { name: 'SMARTOLT-100M-UP', type: 5, fbwKbps: 64, abwKbps: 64, mbwKbps: 110080, speedKbps: 110080 },
        { name: 'SMARTOLT-500M-UP', type: 5, fbwKbps: 64, abwKbps: 64, mbwKbps: 524032, speedKbps: 524032 },
      ]);
      driverRegistry.resolve.mockReturnValue({ getTcontProfiles });

      const result = await service.scanRealSpeedProfiles('olt-1');

      expect(result).toEqual([
        { name: 'SMARTOLT-100M-UP', type: 5, fbwKbps: 64, abwKbps: 64, mbwKbps: 110080, speedKbps: 110080, alreadyTracked: true },
        { name: 'SMARTOLT-500M-UP', type: 5, fbwKbps: 64, abwKbps: 64, mbwKbps: 524032, speedKbps: 524032, alreadyTracked: false },
      ]);
    });

    it('lanza BadRequestException si el driver del fabricante no soporta descubrir perfiles TCONT reales', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      driverRegistry.resolve.mockReturnValue({}); // sin getTcontProfiles

      await expect(service.scanRealSpeedProfiles('olt-1')).rejects.toThrow(BadRequestException);
    });

    it('convierte el rechazo de la OLT en BadRequestException legible, no en un 500 genérico', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getTcontProfiles = jest.fn().mockRejectedValue(new Error('Timeout ejecutando comando OLT'));
      driverRegistry.resolve.mockReturnValue({ getTcontProfiles });

      await expect(service.scanRealSpeedProfiles('olt-1')).rejects.toThrow(BadRequestException);
    });

    it('lanza NotFoundException si la OLT no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(null);
      await expect(service.scanRealSpeedProfiles('olt-x')).rejects.toThrow(NotFoundException);
    });

    it('importDiscoveredSpeedProfile crea el perfil con downKbps=upKbps=speedKbps, un code derivado del nombre real, y un vendorTrafficProfile autogenerado', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue(null);

      const result = await service.importDiscoveredSpeedProfile({ name: 'SMARTOLT-500M-UP', speedKbps: 524032 });

      expect(speedProfileRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'SMARTOLT-500M-UP',
          vendorTcontProfile: 'SMARTOLT-500M-UP',
          downKbps: 524032,
          upKbps: 524032,
          // Bug real confirmado en producción (2026-10-22): sin esto, los ~40
          // perfiles reales importados así nunca tenían traffic-profile, y la
          // bajada del cliente quedaba sin gestionar en la OLT.
          vendorTrafficProfile: 'TRAFFIC-512M',
        }),
      );
      expect(result.vendorTcontProfile).toBe('SMARTOLT-500M-UP');
    });

    it('importDiscoveredSpeedProfile rechaza con ConflictException si ese perfil TCONT ya está registrado', async () => {
      speedProfileRepo.findOneBy.mockResolvedValue({ id: 'p1', vendorTcontProfile: 'SMARTOLT-500M-UP' });

      await expect(
        service.importDiscoveredSpeedProfile({ name: 'SMARTOLT-500M-UP', speedKbps: 524032 }),
      ).rejects.toThrow(/ya está registrado/);
    });
  });

  describe('OnuTypes CRUD (catálogo real, reemplaza el seed roto de la migración 064)', () => {
    it('crea un tipo de ONU GPON nuevo', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue(null);

      const res = await service.createOnuType({
        vendor: 'ZTE',
        model: 'F670L',
        vendorTypeName: 'ZTE-F670L',
        ponType: 'GPON',
      });

      expect(res.vendor).toBe('ZTE');
      expect(onuTypeRepo.save).toHaveBeenCalled();
    });

    it('rechaza la creación si ya existe el mismo fabricante+modelo', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue({ id: 'type-1', vendor: 'ZTE', model: 'F670L' });

      await expect(
        service.createOnuType({ vendor: 'ZTE', model: 'F670L', vendorTypeName: 'ZTE-F670L', ponType: 'GPON' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lanza NotFoundException al actualizar un tipo de ONU inexistente', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue(null);

      await expect(service.updateOnuType('nope', { isActive: false })).rejects.toThrow(NotFoundException);
    });

    it('actualiza un tipo de ONU existente', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue({
        id: 'type-1',
        vendor: 'ZTE',
        model: 'F670L',
        vendorTypeName: 'ZTE-F670L',
        ponType: 'GPON',
        isActive: true,
      });

      const res = await service.updateOnuType('type-1', { isActive: false });

      expect(res.isActive).toBe(false);
      expect(onuTypeRepo.save).toHaveBeenCalled();
    });

    it('rechaza renombrar un tipo de ONU a un fabricante+modelo que ya usa otro registro', async () => {
      onuTypeRepo.findOneBy
        .mockResolvedValueOnce({ id: 'type-1', vendor: 'ZTE', model: 'F670L' }) // el propio registro a editar
        .mockResolvedValueOnce({ id: 'type-2', vendor: 'Huawei', model: 'HG8245H' }); // colisión

      await expect(
        service.updateOnuType('type-1', { vendor: 'Huawei', model: 'HG8245H' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('prohíbe eliminar un tipo de ONU si hay ONUs reales asignadas', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue({ id: 'type-1', vendor: 'ZTE', model: 'F670L' });
      onuRepo.count.mockResolvedValue(3);

      await expect(service.deleteOnuType('type-1')).rejects.toThrow(
        /No se puede eliminar el tipo de ONU.*3 ONU\(s\) real\(es\)/,
      );
    });

    it('elimina un tipo de ONU si no tiene ONUs reales vinculadas', async () => {
      onuTypeRepo.findOneBy.mockResolvedValue({ id: 'type-1', vendor: 'ZTE', model: 'F670L' });
      onuRepo.count.mockResolvedValue(0);

      const res = await service.deleteOnuType('type-1');

      expect(res.success).toBe(true);
      expect(onuTypeRepo.delete).toHaveBeenCalledWith('type-1');
    });

    it('findAllOnuTypes filtra por activos por defecto, y trae todos con includeInactive', async () => {
      onuTypeRepo.find.mockResolvedValue([]);

      await service.findAllOnuTypes('GPON');
      expect(onuTypeRepo.find).toHaveBeenLastCalledWith({
        where: { ponType: 'GPON', isActive: true },
        order: { vendor: 'ASC', model: 'ASC' },
      });

      await service.findAllOnuTypes('GPON', true);
      expect(onuTypeRepo.find).toHaveBeenLastCalledWith({
        where: { ponType: 'GPON' },
        order: { vendor: 'ASC', model: 'ASC' },
      });
    });
  });

  describe('setInterfaceAdminState', () => {
    const olt = { id: 'olt-1', vendor: 'HIOSO', host: '172.16.100.5', port: 2324, username: 'admin', passwordEnc: 'enc' };
    const iface = { id: 'iface-1', name: 'ten-gigabitethernet 1/2', adminState: 'UP', olt };

    it('lanza NotFoundException si la interfaz no existe', async () => {
      ifaceRepo.findOne.mockResolvedValue(null);
      await expect(service.setInterfaceAdminState('iface-x', 'DOWN')).rejects.toThrow(NotFoundException);
    });

    it('lanza BadRequestException si la interfaz no tiene OLT asociada', async () => {
      ifaceRepo.findOne.mockResolvedValue({ ...iface, olt: undefined });
      await expect(service.setInterfaceAdminState('iface-1', 'DOWN')).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si el vendor de la OLT no está registrado', async () => {
      ifaceRepo.findOne.mockResolvedValue(iface);
      driverRegistry.resolve.mockImplementation(() => {
        throw new UnknownOltVendorError('RARO');
      });
      await expect(service.setInterfaceAdminState('iface-1', 'DOWN')).rejects.toThrow(BadRequestException);
    });

    it('llama driver.setInterfaceAdminState con los datos de conexión y persiste adminState', async () => {
      ifaceRepo.findOne.mockResolvedValue({ ...iface });
      const setInterfaceAdminState = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ setInterfaceAdminState });

      const result = await service.setInterfaceAdminState('iface-1', 'DOWN');

      expect(setInterfaceAdminState).toHaveBeenCalledWith(
        { host: '172.16.100.5', port: 2324, username: 'admin', password: expect.any(String) },
        'ten-gigabitethernet 1/2',
        'DOWN',
      );
      expect(result.adminState).toBe('DOWN');
      expect(ifaceRepo.save).toHaveBeenCalledWith(expect.objectContaining({ adminState: 'DOWN' }));
    });

    it('lanza BadRequestException con el mensaje del driver si el equipo rechaza el comando', async () => {
      ifaceRepo.findOne.mockResolvedValue({ ...iface });
      driverRegistry.resolve.mockReturnValue({
        setInterfaceAdminState: jest.fn().mockResolvedValue({ ok: false, error: '% Unknown command' }),
      });

      await expect(service.setInterfaceAdminState('iface-1', 'DOWN')).rejects.toThrow(BadRequestException);
    });

    it('OLT VIA_MIKROTIK: usa el host/puerto resueltos por OltConnectionResolverService, no la IP privada cruda de la OLT (regresión del bug real en OLT-Azua_)', async () => {
      const viaMikrotikOlt = {
        id: 'olt-azua',
        vendor: 'HIOSO',
        host: '192.168.0.88', // IP privada de la OLT detrás del MikroTik -- NUNCA debe llegar al driver
        port: 23,
        connectionMethod: 'VIA_MIKROTIK',
        viaNodeId: 'node-azua-centro',
        natPort: 2324,
        username: 'admin',
        passwordEnc: 'enc',
      };
      ifaceRepo.findOne.mockResolvedValue({ id: 'iface-1', name: 'epon 1/1', adminState: 'UP', olt: viaMikrotikOlt });
      connectionResolver.resolve.mockResolvedValue({
        host: '172.16.100.5', // IP del MikroTik en el túnel WireGuard -- la correcta
        port: 2324, // nat_port de la OLT, no su puerto crudo (23)
        username: 'admin',
        password: 'decrypted-password',
      });
      const setInterfaceAdminState = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ setInterfaceAdminState });

      await service.setInterfaceAdminState('iface-1', 'DOWN');

      expect(connectionResolver.resolve).toHaveBeenCalledWith(viaMikrotikOlt);
      expect(setInterfaceAdminState).toHaveBeenCalledWith(
        expect.objectContaining({ host: '172.16.100.5', port: 2324 }),
        'epon 1/1',
        'DOWN',
      );
      const [calledParams] = setInterfaceAdminState.mock.calls[0];
      expect(calledParams.host).not.toBe('192.168.0.88');
      expect(calledParams.port).not.toBe(23);
    });
  });

  describe('syncSpeedProfileToOlt', () => {
    const olt = { id: 'olt-1', name: 'OLT Central ZTE', vendor: 'ZTE', host: '10.0.0.10', port: 23, username: 'admin', passwordEnc: 'enc' };
    const profile = { id: 'prof-1', name: 'Plan 5 Megas', vendorTcontProfile: 'FIXED5M', upKbps: 5000, downKbps: 5000 };

    it('lanza NotFoundException si la OLT no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(null);
      await expect(service.syncSpeedProfileToOlt('olt-x', 'prof-1')).rejects.toThrow(NotFoundException);
    });

    it('lanza NotFoundException si el perfil no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue(null);
      await expect(service.syncSpeedProfileToOlt('olt-1', 'prof-x')).rejects.toThrow(NotFoundException);
    });

    it('lanza BadRequestException si el perfil no tiene vendorTcontProfile configurado', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue({ ...profile, vendorTcontProfile: null });
      await expect(service.syncSpeedProfileToOlt('olt-1', 'prof-1')).rejects.toThrow(BadRequestException);
    });

    it('llama driver.ensureTcontProfile con el nombre y el ancho de banda de subida del perfil', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue(profile);
      const ensureTcontProfile = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ ensureTcontProfile });

      const result = await service.syncSpeedProfileToOlt('olt-1', 'prof-1');

      expect(ensureTcontProfile).toHaveBeenCalledWith(
        { host: '10.0.0.10', port: 23, username: 'admin', password: expect.any(String) },
        { name: 'FIXED5M', fixedKbps: 5000 },
      );
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/SUBIDA/);
    });

    it('si el perfil tiene vendorTrafficProfile, también llama driver.ensureTrafficProfile con el ancho de banda de bajada', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue({ ...profile, vendorTrafficProfile: 'TRAFFIC5M' });
      const ensureTcontProfile = jest.fn().mockResolvedValue({ ok: true });
      const ensureTrafficProfile = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ ensureTcontProfile, ensureTrafficProfile });

      const result = await service.syncSpeedProfileToOlt('olt-1', 'prof-1');

      expect(ensureTrafficProfile).toHaveBeenCalledWith(
        { host: '10.0.0.10', port: 23, username: 'admin', password: expect.any(String) },
        { name: 'TRAFFIC5M', downKbps: 5000 },
      );
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/subida.*bajada|TRAFFIC5M/i);
    });

    it('lanza BadRequestException si el TCONT se sincroniza pero el driver rechaza el traffic-profile de bajada', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue({ ...profile, vendorTrafficProfile: 'TRAFFIC5M' });
      driverRegistry.resolve.mockReturnValue({
        ensureTcontProfile: jest.fn().mockResolvedValue({ ok: true }),
        ensureTrafficProfile: jest.fn().mockResolvedValue({ ok: false, error: '% Unknown command' }),
      });

      await expect(service.syncSpeedProfileToOlt('olt-1', 'prof-1')).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException con el mensaje del driver si la OLT rechaza el comando', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue(profile);
      driverRegistry.resolve.mockReturnValue({
        ensureTcontProfile: jest.fn().mockResolvedValue({ ok: false, error: '% Unknown command' }),
      });

      await expect(service.syncSpeedProfileToOlt('olt-1', 'prof-1')).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si el vendor de la OLT no está registrado', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      speedProfileRepo.findOneBy.mockResolvedValue(profile);
      driverRegistry.resolve.mockImplementation(() => {
        throw new UnknownOltVendorError('RARO');
      });

      await expect(service.syncSpeedProfileToOlt('olt-1', 'prof-1')).rejects.toThrow(BadRequestException);
    });

    it('OLT VIA_MIKROTIK: usa el host/puerto resueltos por OltConnectionResolverService, no la IP privada cruda de la OLT', async () => {
      const viaMikrotikOlt = {
        id: 'olt-azua',
        name: 'OLT-Azua_',
        vendor: 'HIOSO',
        host: '192.168.0.88',
        port: 23,
        connectionMethod: 'VIA_MIKROTIK',
        viaNodeId: 'node-azua-centro',
        natPort: 2324,
        username: 'admin',
        passwordEnc: 'enc',
      };
      oltRepo.findOneBy.mockResolvedValue(viaMikrotikOlt);
      speedProfileRepo.findOneBy.mockResolvedValue(profile);
      connectionResolver.resolve.mockResolvedValue({
        host: '172.16.100.5',
        port: 2324,
        username: 'admin',
        password: 'decrypted-password',
      });
      const ensureTcontProfile = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ ensureTcontProfile });

      await service.syncSpeedProfileToOlt('olt-1', 'prof-1');

      expect(connectionResolver.resolve).toHaveBeenCalledWith(viaMikrotikOlt);
      expect(ensureTcontProfile).toHaveBeenCalledWith(
        expect.objectContaining({ host: '172.16.100.5', port: 2324 }),
        { name: 'FIXED5M', fixedKbps: 5000 },
      );
    });
  });

  describe('syncOnuTypeToOlt (acción deliberada del catálogo -- decisión de negocio 2026-10-29: authorizeOnu() ya no crea onu-types a ciegas, esta es ahora la única vía de creación)', () => {
    const olt = { id: 'olt-1', name: 'OLT Central ZTE', vendor: 'ZTE', host: '10.0.0.10', port: 23, username: 'admin', passwordEnc: 'enc' };
    const onuType = { id: 'type-1', model: 'HG8546M', vendorTypeName: 'HUAWEY-HG8546M', ethPorts: 4, potsPorts: 2 };

    it('lanza NotFoundException si la OLT no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(null);
      await expect(service.syncOnuTypeToOlt('olt-x', 'type-1')).rejects.toThrow(NotFoundException);
    });

    it('lanza NotFoundException si el tipo de ONU no existe', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      onuTypeRepo.findOneBy.mockResolvedValue(null);
      await expect(service.syncOnuTypeToOlt('olt-1', 'type-x')).rejects.toThrow(NotFoundException);
    });

    it('lanza BadRequestException si el tipo no tiene vendorTypeName configurado', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      onuTypeRepo.findOneBy.mockResolvedValue({ ...onuType, vendorTypeName: null });
      await expect(service.syncOnuTypeToOlt('olt-1', 'type-1')).rejects.toThrow(BadRequestException);
    });

    it('llama driver.ensureOnuTypeProfile con el nombre real y los puertos eth/pots del tipo', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      onuTypeRepo.findOneBy.mockResolvedValue(onuType);
      const ensureOnuTypeProfile = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ ensureOnuTypeProfile });

      const result = await service.syncOnuTypeToOlt('olt-1', 'type-1');

      expect(ensureOnuTypeProfile).toHaveBeenCalledWith(
        { host: '10.0.0.10', port: 23, username: 'admin', password: expect.any(String) },
        { name: 'HUAWEY-HG8546M', ethPorts: 4, potsPorts: 2 },
      );
      expect(result.success).toBe(true);
      expect(result.message).toContain('HUAWEY-HG8546M');
    });

    it('lanza BadRequestException con el mensaje del driver si la OLT rechaza el comando', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      onuTypeRepo.findOneBy.mockResolvedValue(onuType);
      driverRegistry.resolve.mockReturnValue({
        ensureOnuTypeProfile: jest.fn().mockResolvedValue({ ok: false, error: '% Unknown command' }),
      });

      await expect(service.syncOnuTypeToOlt('olt-1', 'type-1')).rejects.toThrow(BadRequestException);
    });

    it('lanza BadRequestException si el vendor de la OLT no está registrado', async () => {
      oltRepo.findOneBy.mockResolvedValue(olt);
      onuTypeRepo.findOneBy.mockResolvedValue(onuType);
      driverRegistry.resolve.mockImplementation(() => {
        throw new UnknownOltVendorError('RARO');
      });

      await expect(service.syncOnuTypeToOlt('olt-1', 'type-1')).rejects.toThrow(BadRequestException);
    });

    it('OLT VIA_MIKROTIK: usa el host/puerto resueltos por OltConnectionResolverService, no la IP privada cruda de la OLT', async () => {
      const viaMikrotikOlt = {
        id: 'olt-azua',
        name: 'OLT-Azua_',
        vendor: 'HIOSO',
        host: '192.168.0.88',
        port: 23,
        connectionMethod: 'VIA_MIKROTIK',
        viaNodeId: 'node-azua-centro',
        natPort: 2324,
        username: 'admin',
        passwordEnc: 'enc',
      };
      oltRepo.findOneBy.mockResolvedValue(viaMikrotikOlt);
      onuTypeRepo.findOneBy.mockResolvedValue(onuType);
      connectionResolver.resolve.mockResolvedValue({
        host: '172.16.100.5',
        port: 2324,
        username: 'admin',
        password: 'decrypted-password',
      });
      const ensureOnuTypeProfile = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ ensureOnuTypeProfile });

      await service.syncOnuTypeToOlt('olt-1', 'type-1');

      expect(connectionResolver.resolve).toHaveBeenCalledWith(viaMikrotikOlt);
      expect(ensureOnuTypeProfile).toHaveBeenCalledWith(
        expect.objectContaining({ host: '172.16.100.5', port: 2324 }),
        { name: 'HUAWEY-HG8546M', ethPorts: 4, potsPorts: 2 },
      );
    });
  });

  describe('assignVlanToInterface', () => {
    const mockIface = {
      id: 'iface-1',
      name: 'ten-gigabitethernet 1/1',
      olt: {
        vendor: 'HIOSO',
        host: '10.0.0.10',
        port: 23,
        username: 'admin',
        passwordEnc: 'mock-enc',
      },
    };
    const mockVlan = { id: 'vlan-1', vlanId: 400, name: 'Internet' };

    it('asigna la VLAN a la interfaz sin aplicar en hardware (applyToHardware = false)', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue(mockVlan);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.create.mockImplementation((dto) => dto);
      ifaceVlanRepo.save.mockImplementation((entity) => Promise.resolve(entity));

      const res = await service.assignVlanToInterface('iface-1', 'vlan-1', 'TAG', false);

      expect(res.interfaceId).toBe('iface-1');
      expect(res.vlanId).toBe('vlan-1');
      expect(res.mode).toBe('TAG');
      expect(res.applyStatus).toBe('PENDING');
      expect(driverRegistry.resolve).not.toHaveBeenCalled();
    });

    it('aplica la VLAN en la OLT HiOSO mediante driver cuando applyToHardware = true', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue(mockVlan);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.create.mockImplementation((dto) => dto);
      ifaceVlanRepo.save.mockImplementation((entity) => Promise.resolve(entity));

      const configureVlanOnInterface = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ configureVlanOnInterface });

      const res = await service.assignVlanToInterface('iface-1', 'vlan-1', 'TAG', true);

      expect(configureVlanOnInterface).toHaveBeenCalledWith(
        expect.objectContaining({ host: '10.0.0.10', port: 23, username: 'admin' }),
        { interfaceName: 'ten-gigabitethernet 1/1', vlanId: 400, mode: 'TAG' },
      );
      expect(res.applyStatus).toBe('APPLIED');
    });

    it('marca ERROR y lanza BadRequestException si el comando en la OLT falla', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue(mockVlan);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.create.mockImplementation((dto) => dto);
      ifaceVlanRepo.save.mockImplementation((entity) => Promise.resolve(entity));

      const configureVlanOnInterface = jest.fn().mockResolvedValue({ ok: false, error: '% Vlan already exists' });
      driverRegistry.resolve.mockReturnValue({ configureVlanOnInterface });

      await expect(service.assignVlanToInterface('iface-1', 'vlan-1', 'TAG', true)).rejects.toThrow(
        BadRequestException,
      );
      expect(ifaceVlanRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ applyStatus: 'ERROR' }),
      );
    });

    it('OLT VIA_MIKROTIK: usa el host/puerto resueltos por OltConnectionResolverService, no la IP privada cruda de la OLT (regresión del 400 real contra epon 1/1 de OLT-Azua_)', async () => {
      const viaMikrotikIface = {
        id: 'iface-1',
        name: 'epon 1/1',
        olt: {
          id: 'olt-azua',
          vendor: 'HIOSO',
          host: '192.168.0.88',
          port: 23,
          connectionMethod: 'VIA_MIKROTIK',
          viaNodeId: 'node-azua-centro',
          natPort: 2324,
          username: 'admin',
          passwordEnc: 'enc',
        },
      };
      ifaceRepo.findOne.mockResolvedValue(viaMikrotikIface);
      vlanRepo.findOneBy.mockResolvedValue(mockVlan);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.create.mockImplementation((dto) => dto);
      ifaceVlanRepo.save.mockImplementation((entity) => Promise.resolve(entity));
      connectionResolver.resolve.mockResolvedValue({
        host: '172.16.100.5',
        port: 2324,
        username: 'admin',
        password: 'decrypted-password',
      });
      const configureVlanOnInterface = jest.fn().mockResolvedValue({ ok: true });
      driverRegistry.resolve.mockReturnValue({ configureVlanOnInterface });

      const res = await service.assignVlanToInterface('iface-1', 'vlan-1', 'TAG', true);

      expect(connectionResolver.resolve).toHaveBeenCalledWith(viaMikrotikIface.olt);
      expect(configureVlanOnInterface).toHaveBeenCalledWith(
        expect.objectContaining({ host: '172.16.100.5', port: 2324 }),
        { interfaceName: 'epon 1/1', vlanId: 400, mode: 'TAG' },
      );
      const [calledParams] = configureVlanOnInterface.mock.calls[0];
      expect(calledParams.host).not.toBe('192.168.0.88');
      expect(res.applyStatus).toBe('APPLIED');
    });
  });

  describe('scanRealInterfaceVlans (descubrimiento brownfield, confirmado en vivo contra OLT_Tabara_Abajo)', () => {
    const mockIface = {
      id: 'iface-1',
      name: 'gei_1/4/1',
      olt: { id: 'olt-1', vendor: 'ZTE', host: '10.0.0.10', port: 23, username: 'admin', passwordEnc: 'enc' },
    };

    it('distingue las VLANs ya rastreadas de las reales-pero-desconocidas', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      ifaceVlanRepo.find.mockResolvedValue([{ id: 'ifv-1', mode: 'TAG', vlan: { vlanId: 46 } }]);
      const getVlanConfigForInterface = jest.fn().mockResolvedValue([
        { vlanId: 46, mode: 'TAG' },
        { vlanId: 700, mode: 'TAG' },
      ]);
      driverRegistry.resolve.mockReturnValue({ getVlanConfigForInterface });

      const result = await service.scanRealInterfaceVlans('iface-1');

      expect(result).toEqual([
        { vlanId: 46, mode: 'TAG', alreadyTracked: true },
        { vlanId: 700, mode: 'TAG', alreadyTracked: false },
      ]);
      expect(getVlanConfigForInterface).toHaveBeenCalledWith(expect.anything(), 'gei_1/4/1');
    });

    it('lanza BadRequestException si el driver del fabricante no soporta descubrir VLANs reales', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      driverRegistry.resolve.mockReturnValue({}); // sin getVlanConfigForInterface

      await expect(service.scanRealInterfaceVlans('iface-1')).rejects.toThrow(BadRequestException);
    });

    it('convierte el rechazo de la OLT (Error plano del driver) en BadRequestException legible, no en un 500 genérico (regresión real: gei_1/3/X rechazado por la OLT)', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      ifaceVlanRepo.find.mockResolvedValue([]);
      const getVlanConfigForInterface = jest.fn().mockRejectedValue(
        new Error('La OLT rechazó la interfaz "gei_1/3/4": ^\n%Error 20202: Invalid input detected'),
      );
      driverRegistry.resolve.mockReturnValue({ getVlanConfigForInterface });

      await expect(service.scanRealInterfaceVlans('iface-1')).rejects.toThrow(BadRequestException);
      await expect(service.scanRealInterfaceVlans('iface-1')).rejects.toThrow(/rechazó la interfaz/);
    });

    it('lanza NotFoundException si la interfaz no existe', async () => {
      ifaceRepo.findOne.mockResolvedValue(null);
      await expect(service.scanRealInterfaceVlans('iface-x')).rejects.toThrow(NotFoundException);
    });
  });

  describe('importDiscoveredInterfaceVlan', () => {
    const mockIface = {
      id: 'iface-1',
      name: 'gei_1/4/1',
      olt: { id: 'olt-1', name: 'OLT_Tabara_Abajo', vendor: 'ZTE' },
    };

    it('crea un catálogo VLAN placeholder si el número descubierto no existe todavía en net.vlans', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);

      const result = await service.importDiscoveredInterfaceVlan('iface-1', { vlanId: 700, mode: 'TAG' });

      expect(vlanRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ vlanId: 700, name: expect.stringContaining('VLAN 700'), type: 'INTERNET' }),
      );
      expect(result.applyStatus).toBe('APPLIED');
      expect(result.mode).toBe('TAG');
    });

    it('reutiliza el catálogo VLAN existente en vez de crear uno duplicado', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue({ id: 'vlan-1', vlanId: 46, name: 'TR-069' });
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);

      await service.importDiscoveredInterfaceVlan('iface-1', { vlanId: 46, mode: 'TAG' });

      expect(vlanRepo.save).not.toHaveBeenCalled();
    });

    it('respeta el "type" real que manda el operador en vez de asumir siempre "INTERNET" -- mismo bug real confirmado (2026-10-30) que en importDiscoveredVlan (descubrimiento por nodo MikroTik)', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue(null);
      ifaceVlanRepo.findOneBy.mockResolvedValue(null);

      await service.importDiscoveredInterfaceVlan('iface-1', { vlanId: 4069, mode: 'TAG', type: 'TR069' });

      expect(vlanRepo.save).toHaveBeenCalledWith(expect.objectContaining({ vlanId: 4069, type: 'TR069' }));
    });

    it('rechaza con ConflictException si esa VLAN+modo ya estaba registrada para esta interfaz', async () => {
      ifaceRepo.findOne.mockResolvedValue(mockIface);
      vlanRepo.findOneBy.mockResolvedValue({ id: 'vlan-1', vlanId: 46, name: 'TR-069' });
      ifaceVlanRepo.findOneBy.mockResolvedValue({ id: 'ifv-existing' });

      await expect(
        service.importDiscoveredInterfaceVlan('iface-1', { vlanId: 46, mode: 'TAG' }),
      ).rejects.toThrow(/ya está registrada/);
    });

    it('lanza NotFoundException si la interfaz no existe', async () => {
      ifaceRepo.findOne.mockResolvedValue(null);
      await expect(
        service.importDiscoveredInterfaceVlan('iface-x', { vlanId: 46, mode: 'TAG' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('scanRealTrafficProfiles y getOltProfilesCatalog', () => {
    const mockOlt = {
      id: 'olt-zte-1',
      name: 'OLT_Tabara_Abajo',
      vendor: 'ZTE',
    };

    it('scanRealTrafficProfiles descubre perfiles y marca alreadyTracked si coinciden con vendorTrafficProfile', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getTrafficProfiles = jest.fn().mockResolvedValue([
        { name: 'TRAFFIC-108M', downKbps: 110592 },
        { name: 'TRAFFIC-NUEVO', downKbps: 51200 },
      ]);
      driverRegistry.resolve.mockReturnValue({ getTrafficProfiles });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      speedProfileRepo.find.mockResolvedValue([
        { id: 'sp-1', vendorTrafficProfile: 'TRAFFIC-108M' },
      ]);

      const result = await service.scanRealTrafficProfiles('olt-zte-1');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ name: 'TRAFFIC-108M', downKbps: 110592, alreadyTracked: true });
      expect(result[1]).toEqual({ name: 'TRAFFIC-NUEVO', downKbps: 51200, alreadyTracked: false });
    });

    it('getOltProfilesCatalog devuelve catálogo unificado con tcontProfiles, trafficProfiles y catalogProfiles', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getTcontProfiles = jest.fn().mockResolvedValue([{ name: 'SMARTOLT-100M-UP', type: 5, speedKbps: 110080 }]);
      const getTrafficProfiles = jest.fn().mockResolvedValue([{ name: 'TRAFFIC-108M', downKbps: 110592 }]);
      driverRegistry.resolve.mockReturnValue({ getTcontProfiles, getTrafficProfiles });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      speedProfileRepo.find.mockResolvedValue([
        { id: 'sp-1', name: '100M', vendorTcontProfile: 'SMARTOLT-100M-UP', vendorTrafficProfile: 'TRAFFIC-108M' },
      ]);

      const catalog = await service.getOltProfilesCatalog('olt-zte-1');

      expect(catalog.oltId).toBe('olt-zte-1');
      expect(catalog.vendor).toBe('ZTE');
      expect(catalog.tcontProfiles).toHaveLength(1);
      expect(catalog.tcontProfiles[0].name).toBe('SMARTOLT-100M-UP');
      expect(catalog.trafficProfiles).toHaveLength(1);
      expect(catalog.trafficProfiles[0].name).toBe('TRAFFIC-108M');
      expect(catalog.catalogProfiles).toHaveLength(1);
      expect(catalog.tcontSource).toBe('LIVE');
      expect(catalog.trafficSource).toBe('LIVE');
    });

    it('getOltProfilesCatalog marca tcontSource/trafficSource como CATALOG si la OLT no responde o el fabricante no soporta descubrimiento', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      driverRegistry.resolve.mockReturnValue({});
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      speedProfileRepo.find.mockResolvedValue([
        { id: 'sp-1', name: '100M', vendorTcontProfile: 'SMARTOLT-100M-UP', vendorTrafficProfile: 'TRAFFIC-108M' },
      ]);

      const catalog = await service.getOltProfilesCatalog('olt-zte-1');

      expect(catalog.tcontSource).toBe('CATALOG');
      expect(catalog.trafficSource).toBe('CATALOG');
      expect(catalog.tcontProfiles[0].name).toBe('SMARTOLT-100M-UP');
      expect(catalog.trafficProfiles[0].name).toBe('TRAFFIC-108M');
    });

    it('decisión de negocio (2026-12-04): si el fabricante SÍ soporta confirmar perfiles en vivo (declara getTcontProfiles/getTrafficProfiles) pero esta consulta puntual falló o vino vacía, NO debe caer en silencio al catálogo global -- marca UNAVAILABLE y deja los arrays vacíos, para que "Autorizar ONU" no ofrezca un perfil que podría no existir en ESTA OLT', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt); // vendor: 'ZTE'
      driverRegistry.resolve.mockReturnValue({
        getTcontProfiles: jest.fn().mockRejectedValue(new Error('Timeout de conexión Telnet')),
        getTrafficProfiles: jest.fn().mockResolvedValue([]),
      });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      speedProfileRepo.find.mockResolvedValue([
        { id: 'sp-1', name: '100M', vendorTcontProfile: 'SMARTOLT-100M-UP', vendorTrafficProfile: 'TRAFFIC-108M' },
      ]);

      const catalog = await service.getOltProfilesCatalog('olt-zte-1');

      expect(catalog.tcontSource).toBe('UNAVAILABLE');
      expect(catalog.trafficSource).toBe('UNAVAILABLE');
      expect(catalog.tcontProfiles).toEqual([]);
      expect(catalog.trafficProfiles).toEqual([]);
      // El catálogo global se sigue devolviendo tal cual -- lo sigue usando
      // la vista "Perfiles de Velocidad" para decidir qué sincronizar.
      expect(catalog.catalogProfiles).toHaveLength(1);
    });

    it('regresión (perfiles mezclados, OLT Azua-Centro): el catálogo de respaldo NUNCA debe incluir perfiles de OTRO fabricante, solo los genéricos (vendor null) y los del mismo fabricante que la OLT', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt); // vendor: 'ZTE'
      driverRegistry.resolve.mockReturnValue({}); // sin descubrimiento en vivo -> fuerza el fallback
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      speedProfileRepo.find.mockResolvedValue([
        { id: 'sp-zte', name: '100M ZTE', vendor: 'ZTE', vendorTcontProfile: 'SMARTOLT-100M-UP', vendorTrafficProfile: 'TRAFFIC-108M' },
        { id: 'sp-huawei', name: '100M Huawei', vendor: 'Huawei', vendorTcontProfile: 'HUAWEI-TCONT-100M', vendorTrafficProfile: 'HUAWEI-TRAFFIC-100M' },
        { id: 'sp-generico', name: '50M genérico', vendorTcontProfile: 'TCONT-50M', vendorTrafficProfile: 'TRAFFIC-50M' },
      ]);

      const catalog = await service.getOltProfilesCatalog('olt-zte-1');

      const tcontNames = catalog.tcontProfiles.map((p) => p.name);
      const trafficNames = catalog.trafficProfiles.map((p) => p.name);
      expect(tcontNames).toEqual(['SMARTOLT-100M-UP', 'TCONT-50M']);
      expect(trafficNames).toEqual(['TRAFFIC-108M', 'TRAFFIC-50M']);
      expect(tcontNames).not.toContain('HUAWEI-TCONT-100M');
      expect(trafficNames).not.toContain('HUAWEI-TRAFFIC-100M');
      expect(catalog.catalogProfiles.map((p: any) => p.id)).toEqual(['sp-zte', 'sp-generico']);
    });
  });

  describe('getOltOnuTypesCatalog -- decisión de negocio (2026-11-07, caso real OLT_AZUA_CENTRO_C300): los tipos para autorizar SOLO pueden venir de la OLT real, nunca del catálogo genérico de Sumtech', () => {
    const mockOlt = { id: 'olt-zte-1', name: 'OLT_Tabara_Abajo', vendor: 'ZTE' };

    it('source LIVE: descubre los tipos reales, incluye el perfil universal "ALL", y los registra automáticamente en net.onu_types sin que el operador haga nada', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getOnuTypes = jest.fn().mockResolvedValue([
        { name: 'ALL', ponType: 'gpon', maxTcont: 255 },
        { name: 'ZTE-F622', ponType: 'gpon', description: '4ETH, 2POTS' },
        { name: 'HUAWEY-HG8546M', ponType: 'gpon', description: '4ETH,1POTS' },
      ]);
      driverRegistry.resolve.mockReturnValue({ getOnuTypes });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      onuTypeRepo.findOneBy.mockResolvedValue(null); // ninguno existe todavía en net.onu_types

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1');

      expect(catalog.source).toBe('LIVE');
      expect(catalog.onuTypes.map((t: any) => t.vendorTypeName)).toEqual(['ALL', 'ZTE-F622', 'HUAWEY-HG8546M']);
      expect(catalog.onuTypes.every((t: any) => t.confirmedOnOlt === true)).toBe(true);
      expect(onuTypeRepo.create).toHaveBeenCalledWith({
        vendor: 'Genérico', model: 'ALL', vendorTypeName: 'ALL', ponType: 'GPON', ethPorts: undefined, potsPorts: undefined,
      });
      expect(onuTypeRepo.create).toHaveBeenCalledWith({
        vendor: 'ZTE', model: 'F622', vendorTypeName: 'ZTE-F622', ponType: 'GPON', ethPorts: 4, potsPorts: 2,
      });
      expect(onuTypeRepo.create).toHaveBeenCalledWith({
        vendor: 'HUAWEY', model: 'HG8546M', vendorTypeName: 'HUAWEY-HG8546M', ponType: 'GPON', ethPorts: 4, potsPorts: 1,
      });
    });

    it('reutiliza el registro existente por vendorTypeName en vez de duplicarlo cuando ya fue registrado en una consulta anterior', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getOnuTypes = jest.fn().mockResolvedValue([{ name: 'ZTE-F622', ponType: 'gpon', description: '4ETH, 2POTS' }]);
      driverRegistry.resolve.mockReturnValue({ getOnuTypes });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      const existing = { id: 'type-existing', vendor: 'ZTE', model: 'F622', vendorTypeName: 'ZTE-F622', ponType: 'GPON' };
      onuTypeRepo.findOneBy.mockResolvedValue(existing);

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1');

      expect(catalog.onuTypes).toEqual([{ ...existing, confirmedOnOlt: true }]);
      expect(onuTypeRepo.create).not.toHaveBeenCalled();
    });

    it('filtra por ponType cuando se solicita (EPON vs GPON mezclados en la misma OLT)', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getOnuTypes = jest.fn().mockResolvedValue([
        { name: 'ZTE-F622', ponType: 'gpon', description: '4ETH, 2POTS' },
        { name: 'ZTE-D400', ponType: 'epon', description: '4FE' },
      ]);
      driverRegistry.resolve.mockReturnValue({ getOnuTypes });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });
      onuTypeRepo.findOneBy.mockImplementation(({ vendorTypeName, vendor, model }: any) =>
        Promise.resolve(
          vendorTypeName === 'ZTE-F622' || (vendor === 'ZTE' && model === 'F622')
            ? { id: 'type-gpon', vendor: 'ZTE', model: 'F622', vendorTypeName: 'ZTE-F622', ponType: 'GPON' }
            : vendorTypeName === 'ZTE-D400' || (vendor === 'ZTE' && model === 'D400')
            ? { id: 'type-epon', vendor: 'ZTE', model: 'D400', vendorTypeName: 'ZTE-D400', ponType: 'EPON' }
            : null,
        ),
      );

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1', 'GPON');

      expect(catalog.onuTypes.map((t: any) => t.vendorTypeName)).toEqual(['ZTE-F622']);
    });

    it('source UNAVAILABLE con lista vacía (nunca cae al catálogo genérico) si el fabricante no soporta descubrimiento', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      driverRegistry.resolve.mockReturnValue({}); // sin getOnuTypes

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1');

      expect(catalog.source).toBe('UNAVAILABLE');
      expect(catalog.onuTypes).toEqual([]);
      expect(catalog.reason).toMatch(/no soporta descubrir/i);
    });

    it('source UNAVAILABLE si no se pudo resolver la conexión a la OLT', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      driverRegistry.resolve.mockReturnValue({ getOnuTypes: jest.fn() });
      connectionResolver.resolve.mockRejectedValue(new Error('timeout'));

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1');

      expect(catalog.source).toBe('UNAVAILABLE');
      expect(catalog.onuTypes).toEqual([]);
    });

    it('source UNAVAILABLE si la OLT rechaza el comando "show onu-type"', async () => {
      oltRepo.findOneBy.mockResolvedValue(mockOlt);
      const getOnuTypes = jest.fn().mockRejectedValue(new Error('%Error 20201: comando no soportado'));
      driverRegistry.resolve.mockReturnValue({ getOnuTypes });
      connectionResolver.resolve.mockResolvedValue({ host: '10.0.0.1' });

      const catalog = await service.getOltOnuTypesCatalog('olt-zte-1');

      expect(catalog.source).toBe('UNAVAILABLE');
      expect(catalog.onuTypes).toEqual([]);
      expect(catalog.reason).toContain('%Error 20201');
    });
  });
});


