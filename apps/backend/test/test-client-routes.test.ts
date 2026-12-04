import { describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/test-app.js';

describe('browser test client routes', () => {
  it('redirects the root to the no-store test client', async () => {
    const app = await createTestApp();
    try {
      const root = await app.inject({ method: 'GET', url: '/' });
      expect(root.statusCode).toBe(302);
      expect(root.headers.location).toBe('/test-client');

      const page = await app.inject({ method: 'GET', url: '/test-client' });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.headers['content-security-policy']).toContain("script-src 'self'");
      expect(page.headers['referrer-policy']).toBe('no-referrer');
      expect(page.body).toContain('SYNC / LAB');
      expect(page.body).toContain('/test-client/app.js');
      expect(page.body).not.toContain('hostToken');
      expect(page.body).not.toContain('inviteToken');
    } finally {
      await app.close();
    }
  });

  it('serves only allowlisted module and style assets', async () => {
    const app = await createTestApp();
    try {
      const script = await app.inject({ method: 'GET', url: '/test-client/app.js' });
      const styles = await app.inject({ method: 'GET', url: '/test-client/styles.css' });
      const traversal = await app.inject({ method: 'GET', url: '/test-client/package.json' });

      expect(script.statusCode).toBe(200);
      expect(script.headers['content-type']).toContain('application/javascript');
      expect(script.body).toContain('ControlPlaneClient');
      expect(styles.statusCode).toBe(200);
      expect(styles.headers['content-type']).toContain('text/css');
      expect(styles.body).toContain('--host:');
      expect(traversal.statusCode).toBe(404);
      expect(traversal.json()).toEqual({ code: 'NOT_FOUND' });
    } finally {
      await app.close();
    }
  });
});
