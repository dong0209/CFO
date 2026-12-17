import forge from "node-forge";

/**
 * PDF 數位簽章的加密邏輯（PKCS#7／CMS，不依賴 mupdf，方便單元測試）。
 *
 * mupdf.js 沒有內建數位簽章的功能，這裡改用授權與 AGPL-3.0 相容的 node-forge（BSD-3-Clause，
 * 與 GPL-2.0 雙授權）實作真正的 PKCS#7 分離式（detached）簽章：簽章內容是對「文件位元組範圍
 * （ByteRange）」算出的 CMS SignedData，而不只是在頁面上畫一個視覺標記。
 *
 * 採用最經典、最簡單可靠的 PKCS#7 分離式簽章格式：SignerInfo 不含
 * authenticatedAttributes（簽署屬性），簽章直接是對文件內容的雜湊值做 RSA 簽章
 * （等同於歷史上 Acrobat 的 adbe.pkcs7.detached，相容性最好、結構也最單純，容易正確驗證）。
 * 因此這裡不會在 CMS 裡放「簽署時間」；簽署時間改存在 PDF 簽章字典本身的 /M 欄位（由應用程式
 * 填入、未經密碼學驗證，和業界慣例一致），驗證畫面會把它與「有沒有被竄改」分開顯示。
 */

/**
 * 這個模組會在瀏覽器環境（Electron 的 renderer process，`nodeIntegration: false`）執行，沒有
 * Node 的全域 `Buffer` 可用，因此所有位元組／字串轉換都只用純 JS 的 Uint8Array 與迴圈實作，
 * 不依賴 Buffer。逐一字元組字串在 V8 中是攤銷線性時間（rope 字串），一般大小的 PDF 不會是問題。
 */

/** 把 Uint8Array 轉成 forge 慣用的「二進位字串」（每個字元碼對應一個 0–255 的位元組）。 */
export function bytesToBinaryString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** 把 forge 的「二進位字串」轉回 Uint8Array。 */
export function binaryStringToBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

/** 依序接起多個 Uint8Array。 */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 位元組轉小寫十六進位字串（每個位元組固定兩個字元）。 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/** 十六進位字串轉位元組（忽略空白；長度應為偶數，否則最後半位元組會被捨去）。 */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** 把一段純 ASCII 文字寫進位元組陣列的指定位置（原地修改），用來在已序列化的 PDF 內容裡就地置換佔位字串。 */
export function writeAsciiAt(bytes: Uint8Array, text: string, offset: number): void {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i) & 0xff;
}

export interface ParsedCertificate {
  commonName: string | null;
  issuerCommonName: string | null;
  notBefore: Date;
  notAfter: Date;
  selfSigned: boolean;
  serialNumber: string;
}

export interface ParsedPfx extends ParsedCertificate {
  privateKey: forge.pki.PrivateKey;
  certificate: forge.pki.Certificate;
}

function fieldValue(attrs: forge.pki.Certificate["subject"], name: string): string | null {
  const field = attrs.getField(name);
  return field ? String(field.value) : null;
}

function describeCertificate(certificate: forge.pki.Certificate): ParsedCertificate {
  const issuerDer = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(certificate.issuer)).getBytes();
  const subjectDer = forge.asn1.toDer(forge.pki.distinguishedNameToAsn1(certificate.subject)).getBytes();
  return {
    commonName: fieldValue(certificate.subject, "CN"),
    issuerCommonName: fieldValue(certificate.issuer, "CN"),
    notBefore: certificate.validity.notBefore,
    notAfter: certificate.validity.notAfter,
    selfSigned: issuerDer === subjectDer,
    serialNumber: certificate.serialNumber,
  };
}

/**
 * 解析使用者的 .pfx／.p12 憑證檔並用密碼解鎖，取出簽署用的私鑰與憑證。
 * 密碼只在這次呼叫中使用、不會被記錄或儲存；呼叫端應只在簽署當下傳入，簽署完成後即可讓它被回收。
 */
export function parsePfx(pfxBytes: Uint8Array, password: string): ParsedPfx {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const der = forge.util.createBuffer(bytesToBinaryString(pfxBytes));
    const asn1 = forge.asn1.fromDer(der);
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, password);
  } catch {
    throw new Error("無法開啟這個憑證檔，請確認檔案格式正確、密碼是否輸入正確");
  }
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag });
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag });
  const key = keyBags[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]?.key;
  const certificate = certBags[forge.pki.oids.certBag]?.[0]?.cert;
  if (!key || !certificate) throw new Error("這個憑證檔裡沒有找到私鑰與憑證，無法用來簽署");
  return { privateKey: key, certificate, ...describeCertificate(certificate) };
}

/**
 * 對 `contentBytes`（通常是 PDF 文件扣掉簽章欄位本身之後的位元組範圍）建立 PKCS#7／CMS
 * 分離式簽章，回傳 DER 編碼的位元組，供寫進 PDF 簽章字典的 /Contents。
 */
export function buildDetachedSignature(contentBytes: Uint8Array, privateKey: forge.pki.PrivateKey, certificate: forge.pki.Certificate): Uint8Array {
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(bytesToBinaryString(contentBytes));
  p7.addCertificate(certificate);
  p7.addSigner({
    key: privateKey as forge.pki.rsa.PrivateKey,
    certificate,
    digestAlgorithm: forge.pki.oids.sha256,
  });
  p7.sign({ detached: true });
  const der = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return binaryStringToBytes(der);
}

export interface SignatureVerification extends ParsedCertificate {
  /** 用目前的文件位元組重新算出的雜湊，是否與簽章裡記錄的一致；false 代表簽署後文件被改過。 */
  digestMatches: boolean;
  /** 憑證是否受信任、是否遭撤銷：本程式沒有內建信任清單或連線查詢撤銷清單的能力，一律回報「未檢查」，
   *  不會假裝已經驗證過，以免讓人誤以為通過了實際上沒做的檢查。 */
  trust: "unchecked";
  revocation: "unchecked";
  error: string | null;
}

/**
 * 驗證一份 PKCS#7／CMS 分離式簽章（DER 位元組）：重新計算 `contentBytes` 的雜湊、解析簽章內的
 * 憑證，並比對簽章是否真的是用該憑證的私鑰對這份內容簽出來的。
 */
export function verifyDetachedSignature(signatureDer: Uint8Array, contentBytes: Uint8Array): SignatureVerification {
  const unchecked = { trust: "unchecked" as const, revocation: "unchecked" as const };
  try {
    const asn1 = forge.asn1.fromDer(bytesToBinaryString(signatureDer));
    const message = forge.pkcs7.messageFromAsn1(asn1);
    const rawCapture = (message as unknown as { rawCapture: Record<string, unknown> }).rawCapture;
    const certificates = (message as unknown as { certificates: forge.pki.Certificate[] }).certificates;
    const certificate = certificates?.[0];
    if (!certificate) throw new Error("找不到簽章內的憑證");

    const md = forge.md.sha256.create();
    md.update(bytesToBinaryString(contentBytes));
    const digest = md.digest().getBytes();
    const signature = rawCapture.signature as string;
    const publicKey = certificate.publicKey as forge.pki.rsa.PublicKey;
    const digestMatches = publicKey.verify(digest, signature);

    return { ...describeCertificate(certificate), digestMatches, error: null, ...unchecked };
  } catch (error) {
    return {
      commonName: null,
      issuerCommonName: null,
      notBefore: new Date(0),
      notAfter: new Date(0),
      selfSigned: false,
      serialNumber: "",
      digestMatches: false,
      error: error instanceof Error ? error.message : String(error),
      ...unchecked,
    };
  }
}

/** PDF 簽章字典的 /M 欄位格式：D:YYYYMMDDHHmmSS+HH'mm'（固定使用本機時區）。 */
export function formatPdfDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const offH = pad(Math.floor(Math.abs(offsetMin) / 60));
  const offM = pad(Math.abs(offsetMin) % 60);
  return `D:${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${sign}${offH}'${offM}'`;
}

/** 解析 PDF 日期字串（/M 欄位），格式不符時回傳 null，不用猜測的方式顯示。 */
export function parsePdfDate(value: string | null): Date | null {
  if (!value) return null;
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00"] = m;
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  return Number.isNaN(date.getTime()) ? null : date;
}
