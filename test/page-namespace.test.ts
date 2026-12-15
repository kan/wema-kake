import { createExecutionContext, env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createWemaKake } from '../src/index';
import { withPageNamespace, type WemaKakeEnvInput } from '../src/worker/config';

// PAGE の binding を書かない利用側（cf の構成の雛形）のために、ctx.exports.PageDO で補う（issue #148）
describe('PAGE の binding が無いとき', () => {
  const { PAGE, ...withoutPage } = env;

  it('binding があれば、そのまま使う', () => {
    const other = {} as typeof PAGE;
    expect(withPageNamespace(env, { PageDO: other }).PAGE).toBe(PAGE);
  });

  it('無ければ ctx.exports.PageDO で補う', () => {
    expect(withPageNamespace(withoutPage, { PageDO: PAGE }).PAGE).toBe(PAGE);
  });

  it('どちらも無ければ、理由を添えて落ちる', () => {
    expect(() => withPageNamespace(withoutPage, {})).toThrow(/ctx\.exports/);
    expect(() => withPageNamespace(withoutPage, undefined)).toThrow(/PAGE binding/);
  });

  it('実行環境の ctx.exports に PageDO があり、それでページを作って読める', async () => {
    expect(exports).toHaveProperty('PageDO');
    const worker = createWemaKake();
    const ctx = createExecutionContext();
    const call = (path: string, init?: RequestInit) =>
      worker.fetch!(
        new Request(`http://localhost${path}`, init) as Request<unknown, IncomingRequestCfProperties>,
        withoutPage as WemaKakeEnvInput,
        Object.assign(Object.create(ctx), { exports }) as ExecutionContext,
      );
    const created = await call('/api/pages/no-page-binding', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({ title: 'exports' }),
    });
    expect(created.status).toBe(201);
    const snapshot = await call('/api/pages/no-page-binding');
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).toMatchObject({ title: 'exports' });
  });
});
