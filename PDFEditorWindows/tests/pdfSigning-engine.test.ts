import forge from "node-forge";
import { beforeEach, describe, expect, it } from "vitest";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf } from "./helpers";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

/**
 * 產生一組測試用的自簽憑證＋私鑰＋打包成 .pfx（.p12）。姓名故意只用 ASCII：
 * forge 的 PKCS12 封裝路徑對非 ASCII 的 commonName 編碼有已知問題，與簽章本身的正確性無關。
 */
function makeSelfSignedPfx(commonName = "Test Signer", password = "test-pass-123") {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: "commonName", value: commonName }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: "3des" });
  const pfxBytes = new Uint8Array(Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary"));
  return { pfxBytes, password, commonName };
}

describe("數位簽章：hasSignatureFields", () => {
  it("沒有簽章的文件回傳 false", () => {
    const { id } = engine.open(makePdf(1));
    expect(engine.hasSignatureFields(id)).toBe(false);
  });
});

describe("數位簽章：簽署與驗證（PKCS#7／CMS）", () => {
  it("簽完驗證通過：簽署者、憑證資訊正確，且文件沒有被改過", () => {
    const { id } = engine.open(makePdf(1));
    const { pfxBytes, password, commonName } = makeSelfSignedPfx();

    const signedBytes = engine.signDocument(id, 0, [50, 700, 250, 760], pfxBytes, password);

    const reopened = engine.open(signedBytes);
    expect(engine.hasSignatureFields(reopened.id)).toBe(true);

    const results = engine.verifySignatures(reopened.id);
    expect(results).toHaveLength(1);
    const [r] = results;
    expect(r.error).toBeNull();
    expect(r.modifiedSinceSigning).toBe(false);
    expect(r.signerCommonName).toBe(commonName);
    expect(r.selfSigned).toBe(true);
    expect(r.pageIndex).toBe(0);
    expect(r.signingTime).not.toBeNull();
    // 信任與撤銷一律回報「未檢查」，不假裝驗證過實際上沒做的項目
    expect(r.trust).toBe("unchecked");
    expect(r.revocation).toBe("unchecked");
  });

  it("改動一個位元組後驗證失敗：簽署後文件被竄改應該偵測到（第 9 點要求的測試）", () => {
    const { id } = engine.open(makePdf(1));
    const { pfxBytes, password } = makeSelfSignedPfx();
    const signedBytes = engine.signDocument(id, 0, [50, 700, 250, 760], pfxBytes, password);

    const tampered = new Uint8Array(signedBytes);
    // 改動 PDF 檔頭版本號那個位元組：一定存在、確定在簽章涵蓋範圍內（檔案最前面），
    // 且不是簽章內容本身（頁面內容經過壓縮，沒辦法直接從原始位元組找到可讀的文字）。
    const text = Buffer.from(tampered).toString("latin1");
    const idx = text.indexOf("%PDF-1.");
    expect(idx).toBeGreaterThan(-1);
    const versionIdx = idx + "%PDF-1.".length;
    tampered[versionIdx] = tampered[versionIdx] === "6".charCodeAt(0) ? "7".charCodeAt(0) : "6".charCodeAt(0);

    const reopened = engine.open(tampered);
    const [r] = engine.verifySignatures(reopened.id);
    expect(r.modifiedSinceSigning).toBe(true);
    expect(r.error).toBeNull(); // 簽章結構本身還是完整的，只是內容對不上
  });

  it("簽第二次後，第一個簽章仍然有效（增量存檔不會破壞既有簽章，第 9 點要求的測試）", () => {
    const { id } = engine.open(makePdf(2));
    const first = makeSelfSignedPfx("First Signer");
    const second = makeSelfSignedPfx("Second Signer");

    const onceSigned = engine.signDocument(id, 0, [50, 700, 250, 760], first.pfxBytes, first.password, "First Signer");

    const reopened1 = engine.open(onceSigned);
    const twiceSigned = engine.signDocument(reopened1.id, 1, [50, 700, 250, 760], second.pfxBytes, second.password, "Second Signer");

    const reopened2 = engine.open(twiceSigned);
    const results = engine.verifySignatures(reopened2.id);
    expect(results).toHaveLength(2);

    const firstResult = results.find((r) => r.signerCommonName === "First Signer");
    const secondResult = results.find((r) => r.signerCommonName === "Second Signer");
    expect(firstResult).toBeDefined();
    expect(secondResult).toBeDefined();
    // 第一個簽章在第二次簽署之後仍然有效，沒有因為後來追加的簽章而失效
    expect(firstResult?.modifiedSinceSigning).toBe(false);
    expect(secondResult?.modifiedSinceSigning).toBe(false);
    expect(firstResult?.pageIndex).toBe(0);
    expect(secondResult?.pageIndex).toBe(1);
  });

  it("密碼錯誤時丟出看得懂的中文錯誤，不會簽出任何東西", () => {
    const { id } = engine.open(makePdf(1));
    const { pfxBytes } = makeSelfSignedPfx();
    expect(() => engine.signDocument(id, 0, [50, 700, 250, 760], pfxBytes, "wrong-password")).toThrow(/憑證|密碼/);
    expect(engine.hasSignatureFields(id)).toBe(false);
  });

  it("簽署後原本開啟中的文件分頁不受影響（signDocument 在副本上操作）", () => {
    const { id } = engine.open(makePdf(1));
    const { pfxBytes, password } = makeSelfSignedPfx();
    engine.signDocument(id, 0, [50, 700, 250, 760], pfxBytes, password);
    expect(engine.hasSignatureFields(id)).toBe(false);
  });
});

describe("數位簽章：讀入沒有簽章的一般 PDF", () => {
  it("verifySignatures 回傳空陣列，不會誤判", () => {
    const { id } = engine.open(makePdf(1));
    expect(engine.verifySignatures(id)).toEqual([]);
  });
});
