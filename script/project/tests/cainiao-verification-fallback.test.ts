import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { memory } from "./state-storage-mock";
import { accountStatus, clearPlatformLogin, platformSession, savePlatformLogin } from "../services/platform-accounts";
import {
  CAINIAO_RECIPIENT_LIST,
  PlatformWireError,
  readCainiao,
  TAOBAO_VERIFICATION_FALLBACK_URL,
  trustedTaobaoVerifyUrl,
} from "../services/platform-wire";

test("trustedTaobaoVerifyUrl accepts HTTPS Taobao/Tmall URLs and falls back otherwise", () => {
  assert.equal(
    trustedTaobaoVerifyUrl("https://sec.taobao.com/query.htm?smApp=test"),
    "https://sec.taobao.com/query.htm?smApp=test",
  );
  assert.equal(
    trustedTaobaoVerifyUrl("https://verify.tmall.com/check"),
    "https://verify.tmall.com/check",
  );
  assert.equal(trustedTaobaoVerifyUrl("https://evil.example/punish"), TAOBAO_VERIFICATION_FALLBACK_URL);
  assert.equal(trustedTaobaoVerifyUrl("http://sec.taobao.com/query.htm"), TAOBAO_VERIFICATION_FALLBACK_URL);
  assert.equal(trustedTaobaoVerifyUrl("https://user@sec.taobao.com/query.htm"), TAOBAO_VERIFICATION_FALLBACK_URL);
  assert.equal(trustedTaobaoVerifyUrl(""), TAOBAO_VERIFICATION_FALLBACK_URL);
  assert.equal(trustedTaobaoVerifyUrl(undefined), TAOBAO_VERIFICATION_FALLBACK_URL);
});

test("readCainiao throws verification error with fallback URL without expiring login", async (t) => {
  memory.clear();
  const cookie: Cookie = {
    name: "cookie2",
    value: "synthetic-taobao-verify",
    domain: ".taobao.com",
    path: "/",
    isSecure: true,
    isHTTPOnly: true,
    isSessionOnly: false,
  };
  savePlatformLogin("cainiao", "", { kind: "web", cookies: [cookie] }, "synthetic-cainiao-verify");
  const session = platformSession("cainiao")!;
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, {
    Crypto: {
      ...previousCrypto,
      md5: (data: string) => ({ toHexString: () => createHash("md5").update(data).digest("hex") }),
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    ret: ["RGV587_ERROR::SM::哎哟喂,被挤爆啦"],
    data: { url: "https://evil.example/punish" },
  })));
  try {
    await assert.rejects(
      () => readCainiao(session, CAINIAO_RECIPIENT_LIST, {}),
      (error: unknown) => {
        assert.ok(error instanceof PlatformWireError);
        assert.equal(error.reason, "verification");
        assert.equal(error.verifyUrl, TAOBAO_VERIFICATION_FALLBACK_URL);
        return true;
      },
    );
    assert.equal(accountStatus("cainiao").state, "active");
  } finally {
    clearPlatformLogin("cainiao", session.generation);
    Object.assign(globalThis, { Crypto: previousCrypto });
  }
});
