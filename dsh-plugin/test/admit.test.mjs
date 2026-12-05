import test from 'node:test';
import assert from 'node:assert/strict';
import { Context, Service } from '@deepseek-ai/cordis';
import { createAdmitFn } from '../src/index.ts';

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

class FakeAuth extends Service {
  constructor(ctx) {
    super(ctx, 'connection.authentication');
  }

  authenticate(req) {
    return req.headers?.authorization === 'Bearer ok'
      ? { peer: { principal: { kind: 'owner' } } }
      : { rejection: 401 };
  }
}

class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection');
    this.authentication = ctx['connection.authentication'];
  }

  admit(req) {
    return this.authentication.authenticate(req);
  }
}

class TraceableConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection');
  }

  admit(req) {
    return this.authentication.authenticate(req);
  }
}

class LegacyConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection');
  }

  admit(req) {
    return req.headers?.authorization === 'Bearer ok'
      ? { peer: { principal: { kind: 'owner' } } }
      : { rejection: 401 };
  }
}

test('Cordis 4.2 宿主：直调 webCtx.connection.admit 被 inject 纪律拦下，createAdmitFn 走子 fiber 正常放行与拒绝', async (t) => {
  const ctx = new Context();
  const hostFiber = ctx.plugin((c) => {
    new FakeAuth(c);
    c.inject(['connection.authentication'], (cc) => {
      new FakeConnection(cc);
    });
  });

  let capturedWebCtx = null;
  let admit = null;
  const pluginFiber = ctx.plugin((pluginCtx) => {
    pluginCtx.inject(['connection'], (webCtx) => {
      capturedWebCtx = webCtx;
      admit = createAdmitFn(webCtx);
    });
  });
  t.after(async () => {
    await pluginFiber.dispose();
    await hostFiber.dispose();
  });

  await flush();
  assert.ok(capturedWebCtx, 'connection 注入应已就绪');
  assert.ok(admit, 'createAdmitFn 应已构造鉴权函数');

  const okReq = { headers: { authorization: 'Bearer ok' } };
  const badReq = { headers: {} };

  assert.throws(
    () => capturedWebCtx.connection.admit(okReq),
    /cannot get property "connection\.authentication" without inject/,
  );

  assert.deepEqual(admit(okReq), { peer: { principal: { kind: 'owner' } } });
  assert.deepEqual(admit(badReq), { rejection: 401 });
});

test('老宿主：无 connection.authentication 服务时，createAdmitFn 退回直调 webCtx.connection.admit', async (t) => {
  const ctx = new Context();
  const hostFiber = ctx.plugin((c) => {
    new LegacyConnection(c);
  });

  let admit = null;
  const pluginFiber = ctx.plugin((pluginCtx) => {
    pluginCtx.inject(['connection'], (webCtx) => {
      admit = createAdmitFn(webCtx);
    });
  });
  t.after(async () => {
    await pluginFiber.dispose();
    await hostFiber.dispose();
  });

  await flush();
  assert.ok(admit, 'createAdmitFn 应已构造鉴权函数');

  assert.deepEqual(admit({ headers: { authorization: 'Bearer ok' } }), { peer: { principal: { kind: 'owner' } } });
  assert.deepEqual(admit({ headers: {} }), { rejection: 401 });
});

test('子 fiber 卸载后清空 subFiberAdmit 闭包，不再保留已卸载的 authCtx', async (t) => {
  const ctx = new Context();
  const authProviderFiber = ctx.plugin((c) => {
    new FakeAuth(c);
  });
  const connProviderFiber = ctx.plugin((c) => {
    new TraceableConnection(c);
  });

  let admit = null;
  const pluginFiber = ctx.plugin((pluginCtx) => {
    pluginCtx.inject(['connection'], (webCtx) => {
      admit = createAdmitFn(webCtx);
    });
  });
  t.after(async () => {
    await pluginFiber.dispose();
    await connProviderFiber.dispose();
    await authProviderFiber.dispose();
  });

  await flush();
  assert.ok(admit, 'createAdmitFn 应已构造鉴权函数');
  assert.deepEqual(admit({ headers: { authorization: 'Bearer ok' } }), { peer: { principal: { kind: 'owner' } } });

  await authProviderFiber.dispose();
  await flush();

  assert.throws(
    () => admit({ headers: { authorization: 'Bearer ok' } }),
    /cannot get property "connection\.authentication" without inject/,
  );
});
