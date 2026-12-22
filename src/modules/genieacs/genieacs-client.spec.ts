import * as crypto from 'crypto';
import { GenieAcsClient, buildSerialCandidates } from './genieacs-client';

function wpaPsk(ssid: string, password: string): string {
  return crypto.pbkdf2Sync(password, ssid, 4096, 32, 'sha1').toString('hex');
}

describe('GenieAcsClient', () => {
  let http: { get: jest.Mock; post: jest.Mock; delete: jest.Mock };
  let client: GenieAcsClient;

  beforeEach(() => {
    http = { get: jest.fn(), post: jest.fn(), delete: jest.fn() };
    client = new GenieAcsClient({ baseUrl: 'https://acs.sumtech.local', apiKey: 'test-key' }, http);
  });

  it('resolves an exact management MAC uniquely without trying nearby addresses', async () => {
    http.get.mockResolvedValue({ data: [{ _id: '2CB272-F660-ZTEGC687ABB0234' }] });
    expect(await client.findDeviceByExactMac('2cb2.7266.23eb')).toBe('2CB272-F660-ZTEGC687ABB0234');
    expect(http.get).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(http.get.mock.calls[0])).not.toContain('6623ec');
    http.get.mockResolvedValue({ data: [{ _id: 'one' }, { _id: 'two' }] });
    await expect(client.findDeviceByExactMac('2cb2.7266.23eb')).rejects.toThrow('ambigua');
  });

  describe('findDeviceBySerial', () => {
    it('busca por _deviceId._SerialNumber y devuelve el primer _id encontrado', async () => {
      http.get.mockResolvedValue({ data: [{ _id: '00259E-ONT-16' }] });

      const deviceId = await client.findDeviceBySerial('16');

      expect(deviceId).toBe('00259E-ONT-16');
      expect(http.get).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/',
        expect.objectContaining({
          headers: { 'X-API-Key': 'test-key' },
          params: { query: JSON.stringify({ '_deviceId._SerialNumber': '16' }) },
        }),
      );
    });

    it('devuelve null (no es un error) si el CPE nunca hizo bootstrap todavía', async () => {
      http.get.mockResolvedValue({ data: [] });

      const deviceId = await client.findDeviceBySerial('serial-inexistente');

      expect(deviceId).toBeNull();
    });

    it('lanza un error legible si la NBI responde con error', async () => {
      http.get.mockRejectedValue({ response: { status: 401, data: { message: 'invalid key' } } });

      await expect(client.findDeviceBySerial('16')).rejects.toThrow(/401/);
    });

    it('un valor que no tiene forma de MAC y no matchea por serial devuelve null SIN intentar fallback por MAC', async () => {
      http.get.mockResolvedValue({ data: [] });

      const deviceId = await client.findDeviceBySerial('485754435D448091');

      expect(deviceId).toBeNull();
      // Solo el intento por _deviceId._SerialNumber — "485754435D448091" no
      // tiene 12 dígitos hex exactos tras limpiar separadores, así que no
      // vale la pena tantear MACAddress/BSSID.
      expect(http.get).toHaveBeenCalledTimes(1);
    });

    
    describe('resolución bidireccional de seriales GPON (ASCII vs Hex)', () => {
      it('buildSerialCandidates genera correctamente las variantes de Huawei, ZTE, ECOM', () => {
        expect(buildSerialCandidates('HWTC7C8E7143')).toEqual(['HWTC7C8E7143', '485754437C8E7143', '485754437c8e7143']);
        expect(buildSerialCandidates('485754437C8E7143')).toEqual(['485754437C8E7143', 'HWTC7C8E7143', 'hwtc7c8e7143']);
        expect(buildSerialCandidates('ZTEGC7C8E714')).toEqual(['ZTEGC7C8E714', '5A544547C7C8E714', '5a544547c7c8e714']);
        expect(buildSerialCandidates('45434F4D0EF0CF9B')).toEqual(['45434F4D0EF0CF9B', 'ECOM0EF0CF9B', 'ecom0ef0cf9b']);
        expect(buildSerialCandidates('16')).toEqual(['16']);
      });

      it('encuentra el dispositivo cuando el serial GPON se pasa en formato ASCII (HWTC7C8E7143) y GenieACS lo tiene en Hex (485754437C8E7143)', async () => {
        http.get.mockResolvedValue({ data: [{ _id: '00259E-HG8546M-485754437C8E7143' }] });

        const deviceId = await client.findDeviceBySerial('HWTC7C8E7143');

        expect(deviceId).toBe('00259E-HG8546M-485754437C8E7143');
        expect(http.get).toHaveBeenCalledTimes(1);
        const queryArg = JSON.parse(http.get.mock.calls[0][1].params.query);
        expect(queryArg.$or).toEqual(
          expect.arrayContaining([
            { '_deviceId._SerialNumber': 'HWTC7C8E7143' },
            { '_deviceId._SerialNumber': '485754437C8E7143' },
          ]),
        );
      });

      it('encuentra el dispositivo cuando se pasa en formato Hex (485754437C8E7143) y GenieACS lo tiene en ASCII (HWTC7C8E7143)', async () => {
        http.get.mockResolvedValue({ data: [{ _id: '00259E-HG8546M-HWTC7C8E7143' }] });

        const deviceId = await client.findDeviceBySerial('485754437C8E7143');

        expect(deviceId).toBe('00259E-HG8546M-HWTC7C8E7143');
        expect(http.get).toHaveBeenCalledTimes(1);
        const queryArg = JSON.parse(http.get.mock.calls[0][1].params.query);
        expect(queryArg.$or).toEqual(
          expect.arrayContaining([
            { '_deviceId._SerialNumber': '485754437C8E7143' },
            { '_deviceId._SerialNumber': 'HWTC7C8E7143' },
          ]),
        );
      });
    });

    describe('fallback por MAC (ONUs EPON/HiOSO cuyo "serial" en Sumtech es en realidad una MAC)', () => {
      it('si no hay match por serial pero el valor tiene forma de MAC, busca en los parámetros MACAddress/BSSID del árbol TR-069', async () => {
        http.get
          .mockResolvedValueOnce({ data: [] }) // 1) _deviceId._SerialNumber exacto -> nada
          .mockResolvedValueOnce({ data: [{ _id: '00259E-HG8546M-48575443D309A69C' }] }); // 2) match exacto de MAC

        const deviceId = await client.findDeviceBySerial('04:b0:e7:d3:09:a6');

        expect(deviceId).toBe('00259E-HG8546M-48575443D309A69C');
        expect(http.get).toHaveBeenCalledTimes(2);

        const secondCallQuery = JSON.parse(http.get.mock.calls[1][1].params.query);
        expect(secondCallQuery.$or).toEqual(
          expect.arrayContaining([
            { 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value': { $regex: '^04[:-]?b0[:-]?e7[:-]?d3[:-]?09[:-]?a6$', $options: 'i' } },
          ]),
        );
      });

      it('el match por MAC es insensible a mayúsculas/minúsculas y a cómo el CPE separó los octetos (verificado contra GenieACS real)', async () => {
        http.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [{ _id: 'dev-x' }] });

        const deviceId = await client.findDeviceBySerial('B4-54-59-6F-12-04');

        expect(deviceId).toBe('dev-x');
        const secondCallQuery = JSON.parse(http.get.mock.calls[1][1].params.query);
        expect(secondCallQuery.$or[0]).toEqual({
          'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value': {
            $regex: '^b4[:-]?54[:-]?59[:-]?6f[:-]?12[:-]?04$',
            $options: 'i',
          },
        });
      });

      it('sin match exacto de serial ni de MAC, tantea un corrimiento de ±4 en el último octeto como último recurso', async () => {
        http.get
          .mockResolvedValueOnce({ data: [] }) // serial exacto
          .mockResolvedValueOnce({ data: [] }) // MAC exacta
          .mockResolvedValueOnce({ data: [{ _id: '00259E-EG8141A5-485754435D448091' }] }); // MAC cercana (último octeto distinto)

        const deviceId = await client.findDeviceBySerial('b4:54:59:6f:12:04');

        expect(deviceId).toBe('00259E-EG8141A5-485754435D448091');
        expect(http.get).toHaveBeenCalledTimes(3);

        const thirdCallQuery = JSON.parse(http.get.mock.calls[2][1].params.query);
        // UNA sola cláusula por path (no una por combinación path×candidato): el
        // prefijo de los primeros 5 octetos queda fijo y solo el último octeto
        // se alterna dentro de un único regex -- así la query no vuelve a crecer
        // en tamaño sin importar cuántos candidatos de tolerancia se tanteen
        // (ver el 431 "Request Header Fields Too Large" real que motivó esto).
        expect(thirdCallQuery.$or).toHaveLength(15);
        const clause = thirdCallQuery.$or.find(
          (c: any) => 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value' in c,
        );
        expect(clause['InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value']).toEqual({
          $regex: '^b4[:-]?54[:-]?59[:-]?6f[:-]?12[:-]?(?:00|01|02|03|05|06|07|08)$',
          $options: 'i',
        });
        // El valor exacto (delta 0, "04") no debe aparecer en la alternación del tercer intento -- ya se descartó en el segundo.
        expect(clause['InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress._value'].$regex).not.toMatch(/\b04\b/);
      });

      it('la query del nivel de tolerancia se mantiene acotada en tamaño sin importar cuántos candidatos se tanteen (evita el 431 real de producción)', async () => {
        http.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [] });

        await client.findDeviceBySerial('b4:54:59:6f:12:04');

        const thirdCallQueryString = http.get.mock.calls[2][1].params.query as string;
        // Antes del fix, 15 paths × 8 candidatos completos de 12-hex-digitos
        // generaba una query de ~17 000 caracteres sin codificar -- muy por
        // encima de cualquier límite razonable de cabecera HTTP. La versión
        // compacta (prefijo fijo + alternación de solo el último octeto) debe
        // quedar muy por debajo de eso.
        expect(thirdCallQueryString.length).toBeLessThan(4000);
      });

      it('loguea una advertencia cuando el match fue por aproximación de MAC (no exacto)', async () => {
        const warnSpy = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
        http.get
          .mockResolvedValueOnce({ data: [] })
          .mockResolvedValueOnce({ data: [] })
          .mockResolvedValueOnce({ data: [{ _id: 'dev-aproximado' }] });

        await client.findDeviceBySerial('b4:54:59:6f:12:04');

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('dev-aproximado'));
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('aproximación'));
      });

      it('agota los 3 niveles (serial, MAC exacta, MAC cercana) y devuelve null si ninguno matchea', async () => {
        http.get.mockResolvedValue({ data: [] });

        const deviceId = await client.findDeviceBySerial('b4:54:59:6f:12:04');

        expect(deviceId).toBeNull();
        expect(http.get).toHaveBeenCalledTimes(3);
      });

      it('no intenta ningún fallback de MAC si el match por serial ya tuvo éxito', async () => {
        http.get.mockResolvedValueOnce({ data: [{ _id: 'ya-encontrado' }] });

        const deviceId = await client.findDeviceBySerial('b4:54:59:6f:12:04');

        expect(deviceId).toBe('ya-encontrado');
        expect(http.get).toHaveBeenCalledTimes(1);
      });

      it('propaga el error de la NBI si falla durante el intento de fallback por MAC', async () => {
        http.get
          .mockResolvedValueOnce({ data: [] })
          .mockRejectedValueOnce({ response: { status: 500, data: { message: 'mongo down' } } });

        await expect(client.findDeviceBySerial('b4:54:59:6f:12:04')).rejects.toThrow(/500/);
      });
    });
  });

  describe('getDeviceStatus', () => {
    it('parsea un documento TR-098 (InternetGatewayDevice)', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            _lastInform: '2026-09-14T23:18:42.971Z',
            _registered: '2026-09-14T20:00:00.000Z',
            _deviceId: { _Manufacturer: 'Huawei', _SerialNumber: '16' },
            InternetGatewayDevice: {
              LANDevice: {
                '1': {
                  WLANConfiguration: {
                    '1': { SSID: { _value: 'Sumtech_100M_ABC123' } },
                    '2': { SSID: { _value: 'Sumtech_100M_ABC123_5G' } },
                  },
                },
              },
              WANDevice: {
                '1': { WANDSLInterfaceConfig: { X_Sumtech_OpticalRxPower: { _value: '-18.5' } } },
              },
            },
          },
        ],
      });

      const status = await client.getDeviceStatus('00259E-ONT-16');

      expect(status.isTR181).toBe(false);
      expect(status.ssid).toBe('Sumtech_100M_ABC123');
      expect(status.ssid5g).toBe('Sumtech_100M_ABC123_5G');
      expect(status.opticalRxPowerDbm).toBe(-18.5);
      expect(status.manufacturer).toBe('Huawei');
      expect(status.lastInformAt).toEqual(new Date('2026-09-14T23:18:42.971Z'));
      expect(status.tags).toEqual([]);
    });

    it('expone los tags reales del documento ("_tags") -- usados para identificar tenant/OLT en una NBI compartida entre tenants', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            _deviceId: {},
            _tags: ['tenant:sumtech', 'olt:OLT_Tabara_Abajo'],
            InternetGatewayDevice: {},
          },
        ],
      });

      const status = await client.getDeviceStatus('00259E-ONT-16');

      expect(status.tags).toEqual(['tenant:sumtech', 'olt:OLT_Tabara_Abajo']);
    });

    it('parsea un documento TR-181 (Device.*)', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: 'ZTE-ONT-20',
            _deviceId: {},
            Device: {
              WiFi: {
                SSID: { '1': { SSID: { _value: 'Sumtech_200M_XYZ' } } },
              },
              Optical: { Interface: { '1': { OpticalSignalLevel: { _value: '-20.1' } } } },
            },
          },
        ],
      });

      const status = await client.getDeviceStatus('ZTE-ONT-20');

      expect(status.isTR181).toBe(true);
      expect(status.ssid).toBe('Sumtech_200M_XYZ');
      expect(status.opticalRxPowerDbm).toBe(-20.1);
    });

    it('no revienta si faltan parámetros ópticos o de segunda radio (CPE de una sola banda)', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            _deviceId: {},
            InternetGatewayDevice: { LANDevice: { '1': { WLANConfiguration: { '1': { SSID: { _value: 'X' } } } } } },
          },
        ],
      });

      const status = await client.getDeviceStatus('00259E-ONT-16');

      expect(status.ssid).toBe('X');
      expect(status.ssid5g).toBeUndefined();
      expect(status.opticalRxPowerDbm).toBeUndefined();
    });

    it('lanza un error legible si el dispositivo no existe', async () => {
      http.get.mockResolvedValue({ data: [] });

      await expect(client.getDeviceStatus('id-inexistente')).rejects.toThrow(/no tiene ningún dispositivo/);
    });

    it('expone wifiEnabled=true/false (TR-098) sin importar si el CPE lo reporta como boolean real o como string', async () => {
      const docWithEnable = (enableValue: any) => ({
        _id: '00259E-ONT-16',
        _deviceId: {},
        InternetGatewayDevice: { LANDevice: { '1': { WLANConfiguration: { '1': { Enable: { _value: enableValue } } } } } },
      });

      http.get.mockResolvedValue({ data: [docWithEnable(true)] });
      expect((await client.getDeviceStatus('00259E-ONT-16')).wifiEnabled).toBe(true);

      http.get.mockResolvedValue({ data: [docWithEnable(false)] });
      expect((await client.getDeviceStatus('00259E-ONT-16')).wifiEnabled).toBe(false);

      http.get.mockResolvedValue({ data: [docWithEnable('1')] });
      expect((await client.getDeviceStatus('00259E-ONT-16')).wifiEnabled).toBe(true);

      http.get.mockResolvedValue({ data: [docWithEnable('0')] });
      expect((await client.getDeviceStatus('00259E-ONT-16')).wifiEnabled).toBe(false);
    });

    it('expone wifiEnabled (TR-181) desde Device.WiFi.SSID.1.Enable', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: 'ZTE-ONT-20',
            _deviceId: {},
            Device: { WiFi: { SSID: { '1': { SSID: { _value: 'X' }, Enable: { _value: true } } } } },
          },
        ],
      });

      expect((await client.getDeviceStatus('ZTE-ONT-20')).wifiEnabled).toBe(true);
    });

    it('wifiEnabled queda undefined si el CPE nunca reportó el parámetro', async () => {
      http.get.mockResolvedValue({ data: [{ _id: '00259E-ONT-16', _deviceId: {}, InternetGatewayDevice: {} }] });

      expect((await client.getDeviceStatus('00259E-ONT-16')).wifiEnabled).toBeUndefined();
    });
  });

  describe('setWifiRadioEnabled', () => {
    it('TR-098, apaga ambas bandas y reinicia el equipo', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiRadioEnabled('00259E-ONT-16', false, false, true);

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'setParameterValues',
          parameterValues: [
            ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable', 'false', 'xsd:boolean'],
            ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.2.Enable', 'false', 'xsd:boolean'],
          ],
        },
        expect.anything(),
      );
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'reboot' },
        expect.anything(),
      );
    });

    it('TR-098, sin segunda banda, solo escribe .1.Enable', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiRadioEnabled('00259E-ONT-16', false, true, false);

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'setParameterValues',
          parameterValues: [['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.Enable', 'true', 'xsd:boolean']],
        },
        expect.anything(),
      );
    });

    it('TR-181, enciende ambas bandas y NO reinicia el equipo (solo TR-098 lo necesita hoy)', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiRadioEnabled('ZTE-ONT-20', true, true, true);

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/ZTE-ONT-20/tasks/?connection_request=true',
        {
          name: 'setParameterValues',
          parameterValues: [
            ['Device.WiFi.SSID.1.Enable', 'true', 'xsd:boolean'],
            ['Device.WiFi.SSID.2.Enable', 'true', 'xsd:boolean'],
          ],
        },
        expect.anything(),
      );
      expect(http.post).not.toHaveBeenCalledWith(expect.anything(), { name: 'reboot' }, expect.anything());
    });

    it('no revienta si el reinicio automático falla -- el cambio ya quedó guardado en el CPE', async () => {
      http.post.mockImplementation((url: string, body: any) => {
        if (body?.name === 'reboot') return Promise.reject({ response: { status: 500, data: {} } });
        return Promise.resolve({ data: {} });
      });

      await expect(client.setWifiRadioEnabled('00259E-ONT-16', false, false, false)).resolves.toBeUndefined();
    });
  });

  describe('setWifiCredentials', () => {
    it('en TR-098, hace PATCH-equivalente (setParameterValues) sobre WLANConfiguration.1, incluye el PSK hex derivado, marca WIFI_CUSTOMIZED y reinicia el equipo', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'MiCasa', password: 'ClaveSegura123' });

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'setParameterValues',
          parameterValues: [
            ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', 'MiCasa', 'xsd:string'],
            [
              'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
              'ClaveSegura123',
              'xsd:string',
            ],
            [
              'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
              wpaPsk('MiCasa', 'ClaveSegura123'),
              'xsd:string',
            ],
          ],
        },
        expect.anything(),
      );
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tags/WIFI_CUSTOMIZED/',
        {},
        expect.anything(),
      );
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'reboot' },
        expect.anything(),
      );
    });

    it('en TR-181, usa el árbol Device.WiFi.*', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiCredentials('ZTE-ONT-20', true, { ssid: 'MiCasa', password: 'ClaveSegura123' });

      expect(http.post).toHaveBeenCalledWith(
        expect.stringContaining('/tasks/?connection_request=true'),
        {
          name: 'setParameterValues',
          parameterValues: [
            ['Device.WiFi.SSID.1.SSID', 'MiCasa', 'xsd:string'],
            ['Device.WiFi.AccessPoint.1.Security.KeyPassphrase', 'ClaveSegura123', 'xsd:string'],
          ],
        },
        expect.anything(),
      );
    });

    it('incluye la segunda radio (5GHz) solo si se provee ssid5g', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiCredentials('00259E-ONT-16', false, {
        ssid: 'MiCasa',
        ssid5g: 'MiCasa_5G',
        password: 'ClaveSegura123',
      });

      const [, body] = http.post.mock.calls[0];
      expect(body.parameterValues).toEqual(
        expect.arrayContaining([
          ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.2.SSID', 'MiCasa_5G', 'xsd:string'],
          [
            'InternetGatewayDevice.LANDevice.1.WLANConfiguration.2.PreSharedKey.1.KeyPassphrase',
            'ClaveSegura123',
            'xsd:string',
          ],
          [
            'InternetGatewayDevice.LANDevice.1.WLANConfiguration.2.PreSharedKey.1.PreSharedKey',
            wpaPsk('MiCasa_5G', 'ClaveSegura123'),
            'xsd:string',
          ],
        ]),
      );
    });

    it('codifica el deviceId aunque contenga caracteres especiales (%)', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiCredentials('00259E-EchoLife%20HG8245H5-16', false, {
        ssid: 'X',
        password: 'ClaveSegura123',
      });

      expect(http.post.mock.calls[0][0]).toContain(encodeURIComponent('00259E-EchoLife%20HG8245H5-16'));
    });

    it('lanza un error legible si la tarea falla', async () => {
      http.post.mockRejectedValue({ response: { status: 500, data: {} } });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'ClaveSegura123' }),
      ).rejects.toThrow(/500/);
    });

    it('lanza error si GenieACS respondió 2xx pero el CPE rechazó la clave (fault real de setParameterValues)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-123' } });
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16:task_task-123',
            message: 'Invalid arguments',
            detail: {
              faultCode: '9003',
              faultString: 'Invalid arguments',
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: '12345678' }),
      ).rejects.toThrow(/Invalid parameter value/);

      // No debe marcar WIFI_CUSTOMIZED si el CPE rechazó el cambio real.
      expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('no revienta si GenieACS no devolvió el _id de la tarea (no se puede verificar, no se asume fallo)', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'ClaveSegura123' });

      expect(http.get).not.toHaveBeenCalled();
      // setParameterValues + tag WIFI_CUSTOMIZED + reboot (reinicio obligatorio para que el radio tome el PSK nuevo).
      expect(http.post).toHaveBeenCalledTimes(3);
    });

    it('confirma éxito (sin fault registrado), marca WIFI_CUSTOMIZED y reinicia el equipo', async () => {
      http.post.mockResolvedValue({ data: { _id: 'task-456' } });
      http.get.mockResolvedValue({ data: [] });

      await client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'ClaveSegura123' });

      expect(http.get).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/faults/',
        expect.objectContaining({
          params: { query: JSON.stringify({ _id: '00259E-ONT-16:task_task-456' }) },
        }),
      );
      expect(http.post).toHaveBeenCalledTimes(3);
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'reboot' },
        expect.anything(),
      );
    });

    it('no revienta si el reinicio automático falla -- la clave ya quedó guardada, solo se registra el warning', async () => {
      http.post.mockImplementation((url: string, body: any) => {
        if (body?.name === 'reboot') {
          return Promise.reject({ response: { status: 500, data: {} } });
        }
        return Promise.resolve({ data: {} });
      });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'ClaveSegura123' }),
      ).resolves.toBeUndefined();
    });

    // CONFIRMADO EN VIVO (2026-10-25) contra el fault real de GenieACS de
    // producción (deviceId "987DDD-HG8546M%2DXPON-CMDCDD4D131E"): este
    // equipo rechaza el PSK precalculado con fault 9007 en AMBAS bandas,
    // tumbando el lote completo -- pese a que el SSID y el KeyPassphrase eran
    // válidos (confirmado que el cliente SÍ pudo guardar el KeyPassphrase a
    // mano desde la UI de GenieACS, sin el PSK). Ver SetParameterValuesFaultError.
    it('si el único fault es sobre "PreSharedKey.1.PreSharedKey", reintenta SIN el PSK precalculado y logra aplicar el cambio', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fail-psk' } }); // 1er intento: setParameterValues CON PSK
      http.get.mockResolvedValueOnce({
        data: [
          {
            _id: '00259E-ONT-16:task_task-fail-psk',
            message: 'Invalid arguments',
            detail: {
              faultCode: '9003',
              faultString: 'Invalid arguments',
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });
      http.post.mockResolvedValueOnce({ data: { _id: 'task-retry-ok' } }); // 2do intento: setParameterValues SIN PSK
      http.get.mockResolvedValueOnce({ data: [] }); // el reintento no tiene fault
      http.post.mockResolvedValue({ data: {} }); // tag WIFI_CUSTOMIZED + reboot

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'MiCasa', password: 'c12345678' }),
      ).resolves.toBeUndefined();

      // 1er intento SÍ incluye el PSK precalculado.
      expect(http.post.mock.calls[0][1].parameterValues).toEqual(
        expect.arrayContaining([
          [
            'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
            wpaPsk('MiCasa', 'c12345678'),
            'xsd:string',
          ],
        ]),
      );
      // 2do intento (reintento) NO debe incluir el PSK precalculado, pero sí el SSID y el KeyPassphrase.
      const retryParams = http.post.mock.calls[1][1].parameterValues;
      expect(retryParams).toEqual([
        ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', 'MiCasa', 'xsd:string'],
        ['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase', 'c12345678', 'xsd:string'],
      ]);
      // Tras el éxito del reintento, sigue marcando WIFI_CUSTOMIZED y reiniciando.
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tags/WIFI_CUSTOMIZED/',
        {},
        expect.anything(),
      );
      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'reboot' },
        expect.anything(),
      );
    });

    it('captura AMBOS parámetros rechazados cuando el fault ocurre en las 2 bandas (2.4GHz y 5GHz) -- bug real: antes solo se leía setParameterValuesFault[0]', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fail-both' } });
      http.get.mockResolvedValueOnce({
        data: [
          {
            _id: '00259E-ONT-16:task_task-fail-both',
            message: 'Invalid arguments',
            detail: {
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.2.PreSharedKey.1.PreSharedKey',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });
      http.post.mockResolvedValueOnce({ data: { _id: 'task-retry-ok' } });
      http.get.mockResolvedValueOnce({ data: [] });
      http.post.mockResolvedValue({ data: {} });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, {
          ssid: 'MiCasa',
          ssid5g: 'MiCasa_5G',
          password: 'c12345678',
        }),
      ).resolves.toBeUndefined();

      // El reintento omite el PSK precalculado en AMBAS bandas.
      const retryParams = http.post.mock.calls[1][1].parameterValues;
      expect(retryParams.some((p: string[]) => p[0].endsWith('.PreSharedKey.1.PreSharedKey'))).toBe(false);
    });

    it('si el fault incluye un parámetro distinto al PSK (ej. SSID inválido), NO reintenta y reporta el fault real completo', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fail-ssid' } });
      http.get.mockResolvedValueOnce({
        data: [
          {
            _id: '00259E-ONT-16:task_task-fail-ssid',
            message: 'Invalid arguments',
            detail: {
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'c12345678' }),
      ).rejects.toThrow(/WLANConfiguration\.1\.SSID.*WLANConfiguration\.1\.PreSharedKey\.1\.PreSharedKey/s);

      // Nunca reintenta -- solo el intento original.
      expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('si el reintento sin PSK TAMBIÉN falla, reporta ese segundo error (el equipo está rechazando algo más)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fail-psk' } });
      http.get.mockResolvedValueOnce({
        data: [
          {
            _id: '00259E-ONT-16:task_task-fail-psk',
            detail: {
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.PreSharedKey',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fail-again' } });
      http.get.mockResolvedValueOnce({
        data: [
          {
            _id: '00259E-ONT-16:task_task-fail-again',
            detail: {
              setParameterValuesFault: [
                {
                  parameterName: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
                  faultCode: '9007',
                  faultString: 'Invalid parameter value',
                },
              ],
            },
          },
        ],
      });

      await expect(
        client.setWifiCredentials('00259E-ONT-16', false, { ssid: 'X', password: 'c12345678' }),
      ).rejects.toThrow(/KeyPassphrase/);

      expect(http.post).toHaveBeenCalledTimes(2);
    });
  });

  describe('setParameterValues', () => {
    it('lanza error si GenieACS respondió 2xx pero el CPE rechazó el cambio (fault real)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-789' } });
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16:task_task-789',
            message: 'Invalid parameter name',
            detail: { setParameterValuesFault: [{ faultString: 'Invalid parameter name' }] },
          },
        ],
      });

      await expect(
        client.setParameterValues('00259E-ONT-16', [['InternetGatewayDevice.X', 'y', 'xsd:string']]),
      ).rejects.toThrow(/Invalid parameter name/);
    });

    it('resuelve sin error si no hay fault registrado', async () => {
      http.post.mockResolvedValue({ status: 200, data: { _id: 'task-789' } });
      http.get.mockResolvedValue({ data: [] });

      await expect(
        client.setParameterValues('00259E-ONT-16', [['InternetGatewayDevice.X', 'y', 'xsd:string']]),
      ).resolves.toEqual({ status: 'COMPLETED', taskId: 'task-789' });
    });
  });

  describe('strict WAN identity and delivery', () => {
    it('does not use approximate MAC matching when writing a WAN', async () => {
      http.get.mockResolvedValue({ data: [] });
      expect(await client.findDeviceBySerial('b4:54:59:6f:12:04', { exactOnly: true })).toBeNull();
      expect(http.get).toHaveBeenCalledTimes(2);
    });

    it('rejects an ambiguous exact serial instead of taking the first device', async () => {
      http.get.mockResolvedValue({ data: [{ _id: 'first' }, { _id: 'second' }] });
      await expect(client.findDeviceBySerial('DUPLICATED', { exactOnly: true })).rejects.toThrow('ambigua');
    });

    it('reports HTTP 202 as queued even without an immediate fault', async () => {
      http.post.mockResolvedValue({ status: 202, data: { _id: 'queued-task' } });
      http.get.mockResolvedValue({ data: [] });
      await expect(client.setParameterValues('device-1', [['Device.PPP.Interface.1.Enable', 'true', 'xsd:boolean']]))
        .resolves.toEqual({ status: 'QUEUED', taskId: 'queued-task' });
    });

    it('redacts a password echoed by an NBI error response', async () => {
      http.post.mockRejectedValue(new Error('The device rejected Private123!'));
      await expect(client.setParameterValues('device-1', [['Device.PPP.Interface.1.Password', 'Private123!', 'xsd:string']]))
        .rejects.not.toThrow('Private123!');
    });
  });
  describe('objectInstanceExists', () => {
    const instancePath = 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1';

    it('usa "...NumberOfEntries" si existe como parámetro hermano, en vez del nodo del objeto', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            InternetGatewayDevice: {
              WANDevice: {
                '1': {
                  WANConnectionDevice: {
                    '1': {
                      // Nodo "fantasma" declarado por un SetParameterValues previo fallido --
                      // NO debe hacer que esto reporte "existe".
                      WANPPPConnection: { '1': { Enable: { _value: 'true' } } },
                      WANPPPConnectionNumberOfEntries: { _value: '0' },
                    },
                  },
                },
              },
            },
          },
        ],
      });

      await expect(client.objectInstanceExists('00259E-ONT-16', instancePath)).resolves.toBe(false);
    });

    it('reporta true si "...NumberOfEntries" confirma la instancia', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            InternetGatewayDevice: {
              WANDevice: {
                '1': {
                  WANConnectionDevice: {
                    '1': {
                      WANPPPConnection: { '1': { Enable: { _value: 'true' } } },
                      WANPPPConnectionNumberOfEntries: { _value: '1' },
                    },
                  },
                },
              },
            },
          },
        ],
      });

      await expect(client.objectInstanceExists('00259E-ONT-16', instancePath)).resolves.toBe(true);
    });

    it('sin "NumberOfEntries" hermano (ej. TR-181), cae al chequeo directo del nodo', async () => {
      http.get.mockResolvedValue({
        data: [{ Device: { PPP: { Interface: { '1': { Enable: { _value: 'true' } } } } } }],
      });

      await expect(client.objectInstanceExists('ZTE-ONT-20', 'Device.PPP.Interface.1')).resolves.toBe(true);
      await expect(client.objectInstanceExists('ZTE-ONT-20', 'Device.PPP.Interface.2')).resolves.toBe(false);
    });
  });

  describe('addObject', () => {
    it('manda la tarea "addObject" con el objectName dado y verifica el resultado real', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-999' } });
      http.get.mockResolvedValue({ data: [] });

      await client.addObject(
        '00259E-ONT-16',
        'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection',
      );

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'addObject',
          objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection',
        },
        expect.anything(),
      );
    });

    it('lanza error si el CPE rechaza el AddObject (fault real)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-999' } });
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16:task_task-999', message: 'No se pudo crear el objeto' }],
      });

      await expect(
        client.addObject('00259E-ONT-16', 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection'),
      ).rejects.toThrow(/No se pudo crear el objeto/);
    });
  });

  describe('deleteObject', () => {
    it('manda la tarea "deleteObject" con el objectName dado y verifica el resultado real', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-111' } });
      http.get.mockResolvedValue({ data: [] });

      await client.deleteObject(
        '00259E-ONT-16',
        'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1',
      );

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'deleteObject',
          objectName: 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1',
        },
        expect.anything(),
      );
    });

    it('lanza error si el CPE rechaza el DeleteObject (fault real)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-111' } });
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16:task_task-111', message: 'No se pudo eliminar el objeto' }],
      });

      await expect(
        client.deleteObject('00259E-ONT-16', 'InternetGatewayDevice...WANPPPConnection.1'),
      ).rejects.toThrow(/No se pudo eliminar el objeto/);
    });

    it('propaga un error legible si la NBI no responde', async () => {
      http.post.mockRejectedValue({ request: {} });

      await expect(
        client.deleteObject('00259E-ONT-16', 'InternetGatewayDevice...WANPPPConnection.1'),
      ).rejects.toThrow(/No se pudo contactar al servidor GenieACS/);
    });
  });

  describe('getDeviceTasks', () => {
    it('consulta /tasks filtrando por "device" con el límite y orden dados', async () => {
      http.get.mockResolvedValue({ data: [{ _id: 'task-1', name: 'reboot', timestamp: '2026-10-25T10:00:00Z' }] });

      const tasks = await client.getDeviceTasks('00259E-ONT-16', 20);

      expect(tasks).toEqual([{ _id: 'task-1', name: 'reboot', timestamp: '2026-10-25T10:00:00Z' }]);
      expect(http.get).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/tasks/',
        expect.objectContaining({
          params: {
            query: JSON.stringify({ device: '00259E-ONT-16' }),
            limit: 20,
            sort: JSON.stringify({ timestamp: -1 }),
          },
        }),
      );
    });

    it('devuelve arreglo vacío si la NBI no responde un arreglo', async () => {
      http.get.mockResolvedValue({ data: null });

      await expect(client.getDeviceTasks('00259E-ONT-16')).resolves.toEqual([]);
    });

    it('lanza un error legible si la NBI falla', async () => {
      http.get.mockRejectedValue({ response: { status: 500, data: {} } });

      await expect(client.getDeviceTasks('00259E-ONT-16')).rejects.toThrow(/500/);
    });
  });

  describe('deleteTask', () => {
    it('elimina la tarea en /tasks/:taskId', async () => {
      http.delete.mockResolvedValue({ data: {} });

      await client.deleteTask('task-123');

      expect(http.delete).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/tasks/task-123/',
        expect.anything(),
      );
    });

    it('maneja y describe errores de la NBI', async () => {
      http.delete.mockRejectedValue({ response: { status: 404, data: { message: 'task not found' } } });

      await expect(client.deleteTask('task-inexistente')).rejects.toThrow(/404/);
    });
  });

  describe('clearDeviceTasks', () => {
    it('elimina todas las tareas pendientes del dispositivo', async () => {
      http.get.mockResolvedValue({
        data: [{ _id: 'task-1' }, { _id: 'task-2' }],
      });
      http.delete.mockResolvedValue({ data: {} });

      const result = await client.clearDeviceTasks('00259E-ONT-16');

      expect(result).toEqual({ deleted: 2, failed: 0 });
      expect(http.delete).toHaveBeenCalledTimes(2);
      expect(http.delete).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/tasks/task-1/',
        expect.anything(),
      );
      expect(http.delete).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/tasks/task-2/',
        expect.anything(),
      );
    });

    it('continúa si una tarea falla al eliminarse', async () => {
      http.get.mockResolvedValue({
        data: [{ _id: 'task-1' }, { _id: 'task-2' }],
      });
      http.delete
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValueOnce({ data: {} });

      const result = await client.clearDeviceTasks('00259E-ONT-16');

      expect(result).toEqual({ deleted: 1, failed: 1 });
      expect(http.delete).toHaveBeenCalledTimes(2);
    });

    it('retorna 0 eliminadas si la consulta de tareas falla', async () => {
      http.get.mockRejectedValue(new Error('connection error'));

      const result = await client.clearDeviceTasks('00259E-ONT-16');

      expect(result).toEqual({ deleted: 0, failed: 0 });
      expect(http.delete).not.toHaveBeenCalled();
    });
  });

  describe('getDeviceFaults', () => {
    it('consulta /faults filtrando por "device"', async () => {
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16:task_task-1', message: 'Invalid parameter value' }],
      });

      const faults = await client.getDeviceFaults('00259E-ONT-16');

      expect(faults).toEqual([{ _id: '00259E-ONT-16:task_task-1', message: 'Invalid parameter value' }]);
      expect(http.get).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/faults/',
        expect.objectContaining({
          params: expect.objectContaining({ query: JSON.stringify({ device: '00259E-ONT-16' }) }),
        }),
      );
    });
  });

  describe('downloadFile', () => {
    it('manda la tarea "download" con los campos dados y verifica el resultado real', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fw-1' } });
      http.get.mockResolvedValue({ data: [] });

      await client.downloadFile('00259E-ONT-16', {
        fileType: '1 Firmware Upgrade Image',
        url: 'https://minio.sumtech.local/firmware/x.bin?sig=abc',
        fileSize: 12345,
        targetFileName: 'V8.0.10P2',
      });

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        {
          name: 'download',
          fileType: '1 Firmware Upgrade Image',
          url: 'https://minio.sumtech.local/firmware/x.bin?sig=abc',
          fileSize: 12345,
          targetFileName: 'V8.0.10P2',
        },
        expect.anything(),
      );
    });

    it('lanza error si el CPE rechaza la descarga (fault real)', async () => {
      http.post.mockResolvedValueOnce({ data: { _id: 'task-fw-1' } });
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16:task_task-fw-1', message: 'Download rejected' }],
      });

      await expect(
        client.downloadFile('00259E-ONT-16', { fileType: '1 Firmware Upgrade Image', url: 'https://x/f.bin' }),
      ).rejects.toThrow(/Download rejected/);
    });
  });

  describe('clearWifiCustomization', () => {
    it('borra el tag WIFI_CUSTOMIZED', async () => {
      http.delete.mockResolvedValue({ data: {} });

      await client.clearWifiCustomization('00259E-ONT-16');

      expect(http.delete).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tags/WIFI_CUSTOMIZED/',
        expect.anything(),
      );
    });
  });

  describe('rebootDevice', () => {
    it('encola una tarea reboot con connection_request', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.rebootDevice('00259E-ONT-16');

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'reboot' },
        expect.anything(),
      );
    });

    it('lanza un error legible si falla', async () => {
      http.post.mockRejectedValue({ code: 'ECONNABORTED' });

      await expect(client.rebootDevice('00259E-ONT-16')).rejects.toThrow(/tiempo de espera/i);
    });
  });

  describe('resolveWanConnectionIndex', () => {
    it('detecta que la instancia 1 es gestión TR-069 y resuelve el índice 2 para nueva conexión PPPoE', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            InternetGatewayDevice: {
              WANDevice: {
                '1': {
                  WANConnectionDevice: {
                    '1': {
                      WANIPConnection: {
                        '1': {
                          X_HW_SERVICELIST: { _value: 'TR069' },
                          X_HW_VLAN: { _value: '444' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      });

      const res = await client.resolveWanConnectionIndex('00259E-ONT-16', 'PPPOE', 400);

      expect(res.index).toBe(2);
      expect(res.connectionExists).toBe(false);
      expect(res.deviceExists).toBe(false);
    });

    it('reusa la instancia existente que ya tiene PPPoE de internet', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            InternetGatewayDevice: {
              WANDevice: {
                '1': {
                  WANConnectionDevice: {
                    '1': {
                      WANIPConnection: {
                        '1': {
                          X_HW_SERVICELIST: { _value: 'TR069' },
                          X_HW_VLAN: { _value: '444' },
                        },
                      },
                    },
                    '2': {
                      WANPPPConnection: {
                        '1': {
                          X_HW_SERVICELIST: { _value: 'INTERNET' },
                          X_HW_VLAN: { _value: '405' },
                          Username: { _value: 'cliente@sumtech' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      });

      const res = await client.resolveWanConnectionIndex('00259E-ONT-16', 'PPPOE', 405);

      expect(res.index).toBe(2);
      expect(res.connectionExists).toBe(true);
      expect(res.deviceExists).toBe(true);
    });

    it('detecta X_CMCC_VLANIDMark y respeta managementVlan dinámica diferente de 444', async () => {
      http.get.mockResolvedValue({
        data: [
          {
            _id: '00259E-ONT-16',
            InternetGatewayDevice: {
              WANDevice: {
                '1': {
                  WANConnectionDevice: {
                    '1': {
                      WANIPConnection: {
                        '1': {
                          X_CMCC_ServiceList: { _value: 'TR069' },
                          X_CMCC_VLANIDMark: { _value: '100' },
                        },
                      },
                    },
                    '2': {
                      WANPPPConnection: {
                        '1': {
                          X_CMCC_ServiceList: { _value: 'INTERNET' },
                          X_CMCC_VLANIDMark: { _value: '400' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      });

      const res = await client.resolveWanConnectionIndex('00259E-ONT-16', 'PPPOE', 400, 100);

      expect(res.index).toBe(2);
      expect(res.connectionExists).toBe(true);
      expect(res.deviceExists).toBe(true);
    });
  });

  describe('refreshObject', () => {
    it('utiliza la ruta explicita objectPath eliminando el punto final conflictivo', async () => {
      http.post.mockResolvedValue({ data: {} });

      await client.refreshObject('00259E-ONT-16', 'InternetGatewayDevice.WANDevice.1.');

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'refreshObject', objectName: 'InternetGatewayDevice.WANDevice.1' },
        expect.anything(),
      );
    });

    it('detecta raiz TR-098 (InternetGatewayDevice) sin punto final cuando no se pasa objectPath y el CPE no tiene Device', async () => {
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16', InternetGatewayDevice: {} }],
      });
      http.post.mockResolvedValue({ data: {} });

      await client.refreshObject('00259E-ONT-16');

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'refreshObject', objectName: 'InternetGatewayDevice' },
        expect.anything(),
      );
    });

    it('detecta raiz TR-181 (Device) sin punto final cuando no se pasa objectPath y el CPE tiene Device', async () => {
      http.get.mockResolvedValue({
        data: [{ _id: '00259E-ONT-16', Device: {} }],
      });
      http.post.mockResolvedValue({ data: {} });

      await client.refreshObject('00259E-ONT-16');

      expect(http.post).toHaveBeenCalledWith(
        'https://acs.sumtech.local/api/v1/devices/00259E-ONT-16/tasks/?connection_request=true',
        { name: 'refreshObject', objectName: 'Device' },
        expect.anything(),
      );
    });
  });
});
