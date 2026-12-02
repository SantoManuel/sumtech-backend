import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import axios from 'axios';

@Injectable()
export class VpnAgentClient {
  async request<T = any>(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, data?: unknown): Promise<T> {
    const url = process.env.VPN_AGENT_URL || process.env.WIREGUARD_AGENT_URL;
    const token = process.env.VPN_AGENT_TOKEN || process.env.WIREGUARD_AGENT_TOKEN;
    if (!url || !token) throw new ServiceUnavailableException('El agente VPN no está configurado. Contacta al administrador de la plataforma.');
    try {
      return (await axios.request<T>({ method, url: `${url.replace(/\/$/, '')}${path}`, data,
        headers: { Authorization: `Bearer ${token}` }, timeout: 15000, maxRedirects: 0 })).data;
    } catch (error: any) {
      // Never include request bodies/axios errors: they contain tunnel passwords.
      throw new ServiceUnavailableException(error.response?.data?.error || 'El agente VPN no respondió. Puedes reintentar sin crear otro túnel.');
    }
  }
}
