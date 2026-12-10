import { SettingsRepository } from '../repositories/settings.repository';

export const APP_VERSION = '0.1.0';

export class HealthService {
  constructor(private readonly db: D1Database, private readonly settingsRepo?: SettingsRepository) {}

  async check(requestId: string): Promise<{ ok: boolean; body: Record<string, unknown> }> {
    const time = new Date().toISOString();
    try {
      await this.db.prepare('SELECT 1 AS ok').first();
      if (this.settingsRepo) {
        // lightweight best-effort touch omitted to keep /health 0 D1 writes
      }
      return {
        ok: true,
        body: {
          status: 'ok',
          version: APP_VERSION,
          time,
          request_id: requestId,
        },
      };
    } catch {
      return {
        ok: false,
        body: {
          status: 'degraded',
          version: APP_VERSION,
          time,
          request_id: requestId,
        },
      };
    }
  }
}
