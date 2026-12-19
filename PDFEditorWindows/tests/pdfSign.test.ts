import forge from "node-forge";
import { describe, expect, it } from "vitest";
import { buildDetachedSignature, formatPdfDate, parsePdfDate, parsePfx, verifyDetachedSignature } from "../src/engine/pdfSign";

/**
 * 產生一組測試用的自簽憑證＋私鑰＋打包成 .pfx（.p12），供簽章相關測試使用。
 * 姓名故意只用 ASCII：實測發現 forge 的 PKCS12 封裝路徑（toPkcs12Asn1／pkcs12FromAsn1）對
 * 中文等非 ASCII 的 commonName 編碼有問題（即使標明 valueTagClass 為 UTF8String，封裝進
 * PKCS12 後再取出仍會變成亂碼），屬於 forge 本身的限制；簽章與驗證的加密邏輯不受影響，只是
 * 测试用憑證的姓名欄位避開這個已知問題，不代表正式簽署流程要求姓名必須是英文。
 */
function makeSelfSignedPfx(commonName = "Test Signer Alice", password = "test-pass-123") {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: "commonName", value: commonName }, { name: "countryName", value: "TW" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: "3des" });
  const pfxBytes = new Uint8Array(Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary"));
  return { pfxBytes, password, commonName };
}

describe("parsePfx", () => {
  it("用正確密碼可以解析出私鑰與憑證資訊", () => {
    const { pfxBytes, password, commonName } = makeSelfSignedPfx();
    const parsed = parsePfx(pfxBytes, password);
    expect(parsed.commonName).toBe(commonName);
    expect(parsed.selfSigned).toBe(true);
    expect(parsed.notBefore.getTime()).toBeLessThan(Date.now());
    expect(parsed.notAfter.getTime()).toBeGreaterThan(Date.now());
  });

  it("密碼錯誤時丟出看得懂的中文錯誤，而不是原始的加密錯誤", () => {
    const { pfxBytes } = makeSelfSignedPfx();
    expect(() => parsePfx(pfxBytes, "wrong-password")).toThrow(/憑證|密碼/);
  });

  it("不是合法的 .pfx 檔案時丟出看得懂的錯誤", () => {
    expect(() => parsePfx(new Uint8Array([1, 2, 3, 4]), "whatever")).toThrow(/憑證|格式/);
  });
});

describe("buildDetachedSignature／verifyDetachedSignature", () => {
  it("簽完驗證通過：用同一份內容驗證時，簽章有效且內容沒有被竄改", () => {
    const { pfxBytes, password, commonName } = makeSelfSignedPfx();
    const { privateKey, certificate } = parsePfx(pfxBytes, password);
    const content = new TextEncoder().encode("這是待簽署的文件位元組範圍內容");

    const signature = buildDetachedSignature(content, privateKey, certificate);
    const result = verifyDetachedSignature(signature, content);

    expect(result.error).toBeNull();
    expect(result.digestMatches).toBe(true);
    expect(result.commonName).toBe(commonName);
    expect(result.selfSigned).toBe(true);
    // 信任與撤銷一律回報「未檢查」，不假裝驗證過實際上沒做的項目
    expect(result.trust).toBe("unchecked");
    expect(result.revocation).toBe("unchecked");
  });

  it("改動一個位元組後驗證失敗：簽署後文件被竄改應該偵測到", () => {
    const { pfxBytes, password } = makeSelfSignedPfx();
    const { privateKey, certificate } = parsePfx(pfxBytes, password);
    const content = new TextEncoder().encode("這是待簽署的文件位元組範圍內容");
    const signature = buildDetachedSignature(content, privateKey, certificate);

    const tampered = new Uint8Array(content);
    tampered[0] = tampered[0] ^ 0xff; // 改動第一個位元組

    const result = verifyDetachedSignature(signature, tampered);
    expect(result.digestMatches).toBe(false);
    // 憑證本身的資訊仍然讀得到（簽章結構沒壞，只是內容對不上）
    expect(result.error).toBeNull();
    expect(result.commonName).not.toBeNull();
  });

  it("用別人的憑證驗證會失敗（簽章與憑證的公鑰對不上）", () => {
    const signer = makeSelfSignedPfx("Signer A");
    const other = makeSelfSignedPfx("Signer B");
    const signerKey = parsePfx(signer.pfxBytes, signer.password);
    const otherKey = parsePfx(other.pfxBytes, other.password);
    const content = new TextEncoder().encode("內容");

    // 用甲的私鑰簽，卻把乙的憑證放進去：驗證應該用乙的公鑰去對甲的簽章，應該失敗
    const signature = buildDetachedSignature(content, signerKey.privateKey, otherKey.certificate);
    const result = verifyDetachedSignature(signature, content);
    expect(result.digestMatches).toBe(false);
  });
});

describe("formatPdfDate／parsePdfDate", () => {
  it("格式化後可以正確解析回同一個時間（忽略毫秒）", () => {
    const date = new Date(2026, 0, 15, 13, 30, 45);
    const formatted = formatPdfDate(date);
    expect(formatted).toMatch(/^D:20260115133045[+-]\d{2}'\d{2}'$/);
    const parsed = parsePdfDate(formatted);
    expect(parsed?.getTime()).toBe(new Date(2026, 0, 15, 13, 30, 45).getTime());
  });

  it("格式不符或空值時回傳 null，不用猜測的方式顯示", () => {
    expect(parsePdfDate(null)).toBeNull();
    expect(parsePdfDate("不是日期")).toBeNull();
    expect(parsePdfDate("")).toBeNull();
  });
});
