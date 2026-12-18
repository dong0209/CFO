import { beforeEach, describe, expect, it } from "vitest";
import * as mupdf from "mupdf";
import { PdfEngine } from "../src/engine/pdfEngine";
import { makePdf } from "./helpers";

let engine: PdfEngine;

beforeEach(() => {
  engine = new PdfEngine();
});

/** 存檔後用全新的 mupdf 文件重新開啟，模擬「其他 PDF 閱讀器」讀取同一份檔案。 */
function reopenWithPlainMupdf(bytes: Uint8Array): mupdf.PDFDocument {
  return mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
}

function reopenPage(bytes: Uint8Array, index = 0): mupdf.PDFPage {
  return reopenWithPlainMupdf(bytes).loadPage(index) as mupdf.PDFPage;
}

describe("建立表單欄位", () => {
  it("建立文字欄位：有名稱、必填、預設值、字級，存檔後其他 PDF 讀取器（純 mupdf）仍可辨識並填寫", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "text", name: "姓名", rect: [72, 700, 300, 730], required: true, defaultValue: "王小明", fontSize: 14 });

    const widgets = engine.widgets(id, 0);
    expect(widgets).toHaveLength(1);
    expect(widgets[0].kind).toBe("text");
    expect(widgets[0].name).toBe("姓名");
    expect(widgets[0].value).toBe("王小明");

    const bytes = engine.save(id);
    const reopened = reopenWithPlainMupdf(bytes);
    const page = reopened.loadPage(0);
    const rw = page.getWidgets();
    expect(rw).toHaveLength(1);
    expect(rw[0].getFieldType()).toBe("text");
    expect(rw[0].getName()).toBe("姓名");
    expect(rw[0].getValue()).toBe("王小明");
    expect(rw[0].getFieldFlags() & mupdf.PDFWidget.FIELD_IS_REQUIRED).toBeTruthy();
    // AcroForm 必須正確註冊，其他閱讀器才看得到這是表單欄位而非單純裝飾性的註解
    const acroForm = reopened.getTrailer().get("Root").get("AcroForm");
    expect(acroForm.isNull()).toBe(false);
    expect(acroForm.get("Fields").length).toBeGreaterThan(0);
    // 外觀必須已經產生好，不能依賴其他閱讀器自己重畫
    expect(rw[0].getObject().get("AP").get("N").isNull()).toBe(false);
  });

  it("文字欄位可選單行或多行（第 8 點）：multiline 時設定 PDF 的 Multiline 旗標，未設定時維持單行", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "text", name: "單行", rect: [72, 700, 300, 720] });
    engine.addFormField(id, 0, { kind: "text", name: "多行備註", rect: [72, 600, 300, 680], multiline: true });

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const widgets = page.getWidgets();
    const single = widgets.find((w) => w.getName() === "單行")!;
    const multi = widgets.find((w) => w.getName() === "多行備註")!;
    expect(single.getFieldFlags() & mupdf.PDFWidget.TX_FIELD_IS_MULTILINE).toBeFalsy();
    expect(multi.getFieldFlags() & mupdf.PDFWidget.TX_FIELD_IS_MULTILINE).toBeTruthy();
  });

  it("建立核取方塊：預設勾選／未勾選都能正確存檔並讀回", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "checkbox", name: "同意條款", rect: [72, 700, 90, 718], defaultValue: "Yes" });
    engine.addFormField(id, 0, { kind: "checkbox", name: "訂閱電子報", rect: [72, 670, 90, 688] });

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const widgets = page.getWidgets().sort((a, b) => b.getRect()[1] - a.getRect()[1]);
    expect(widgets[0].getFieldType()).toBe("checkbox");
    expect(widgets[0].getValue()).toBe("Yes");
    expect(widgets[1].getValue()).not.toBe("Yes");
  });

  it("預設勾選的核取方塊外觀改用向量線條，不依賴任何字型（第 15 點：mupdf 預設會用未內嵌的 ZapfDingbats，Edge 可能顯示缺字方框）", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "checkbox", name: "同意條款", rect: [72, 700, 90, 718], defaultValue: "Yes" });

    const bytes = engine.save(id);
    const doc = reopenWithPlainMupdf(bytes);
    const widget = doc.loadPage(0).getWidgets()[0];
    const yesAppearance = widget.getObject().get("AP").get("N").get("Yes");
    expect(yesAppearance.isNull()).toBe(false);

    const resources = yesAppearance.get("Resources");
    const usesFont = !resources.isNull() && !resources.get("Font").isNull();
    expect(usesFont).toBe(false);

    const content = Buffer.from(yesAppearance.readStream().asUint8Array()).toString();
    expect(content).not.toContain("Tf"); // 不應呼叫文字繪製運算子
    expect(content).toMatch(/[ml]\s/); // 應該用向量線條（moveto／lineto）畫出勾選符號
  });

  it("建立下拉選單：選項清單與預設選取值正確存檔並讀回", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "dropdown", name: "部門", rect: [72, 700, 220, 724], options: ["業務部", "財務部", "工程部"], defaultValue: "財務部" });

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const widget = page.getWidgets()[0];
    expect(widget.getFieldType()).toBe("combobox");
    expect(widget.getOptions()).toEqual(["業務部", "財務部", "工程部"]);
    expect(widget.getValue()).toBe("財務部");
  });

  it("建立 date 欄位：視為一般文字欄位，保留預設日期文字", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "date", name: "簽署日期", rect: [72, 700, 220, 724], defaultValue: "2026/01/01" });
    const widgets = engine.widgets(id, 0);
    expect(widgets[0].kind).toBe("text");
    expect(widgets[0].value).toBe("2026/01/01");
  });

  it("radio：同一群組多個按鈕用 Parent／Kids 結構歸成一組，只有一個會被選取，且其他閱讀器能辨識為同一組", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "radio", name: "性別", rect: [72, 700, 90, 718], radioValue: "男", defaultValue: "女" });
    engine.addFormField(id, 0, { kind: "radio", name: "性別", rect: [110, 700, 128, 718], radioValue: "女", defaultValue: "女" });

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const widgets = page.getWidgets();
    expect(widgets).toHaveLength(2);
    expect(widgets.every((w) => w.isRadioButton())).toBe(true);
    expect(widgets.every((w) => w.getName() === "性別")).toBe(true);
    // 群組共用欄位值：兩個按鈕回報的 value 都是目前選取的那個
    expect(widgets.every((w) => w.getValue() === "女")).toBe(true);
    // 但實際「被勾選」的狀態（AS）只有一個是「女」，另一個是 Off
    const states = widgets.map((w) => w.getObject().get("AS").asName());
    expect(states.filter((s) => s === "女")).toHaveLength(1);
    expect(states.filter((s) => s === "Off")).toHaveLength(1);
    // AcroForm/Fields 只應該有一個「性別」父欄位，不是兩個獨立欄位
    const acroFields = reopenWithPlainMupdf(bytes).getTrailer().get("Root").get("AcroForm").get("Fields");
    let groupCount = 0;
    for (let i = 0; i < acroFields.length; i++) {
      const f = acroFields.get(i).resolve();
      if (!f.get("T").isNull() && f.get("T").asString() === "性別") groupCount++;
    }
    expect(groupCount).toBe(1);
  });

  it("搬移／縮放既有欄位：rect 正確更新並保留", () => {
    const { id } = engine.open(makePdf(1));
    const fieldId = engine.addFormField(id, 0, { kind: "text", name: "地址", rect: [72, 700, 200, 720] });
    engine.moveFormField(id, 0, fieldId, [100, 600, 260, 630]);
    const widgets = engine.widgets(id, 0);
    expect(widgets[0].rect).toEqual([100, 600, 260, 630]);
  });

  it("刪除欄位：從頁面與 AcroForm 中一併移除", () => {
    const { id } = engine.open(makePdf(1));
    const fieldId = engine.addFormField(id, 0, { kind: "text", name: "備註", rect: [72, 700, 200, 720] });
    engine.addFormField(id, 0, { kind: "text", name: "電話", rect: [72, 650, 200, 670] });
    expect(engine.widgets(id, 0)).toHaveLength(2);

    engine.deleteFormField(id, 0, fieldId);
    const remaining = engine.widgets(id, 0);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].name).toBe("電話");

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    expect(page.getWidgets()).toHaveLength(1);
  });

  it("刪除 radio 群組中的一個按鈕：只移除該按鈕，留下的按鈕仍是合法的同一組", () => {
    const { id } = engine.open(makePdf(1));
    const first = engine.addFormField(id, 0, { kind: "radio", name: "方案", rect: [72, 700, 90, 718], radioValue: "A" });
    engine.addFormField(id, 0, { kind: "radio", name: "方案", rect: [110, 700, 128, 718], radioValue: "B" });
    engine.deleteFormField(id, 0, first);

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const widgets = page.getWidgets();
    expect(widgets).toHaveLength(1);
    expect(widgets[0].isRadioButton()).toBe(true);
    expect(widgets[0].getName()).toBe("方案");
  });

  it("tab 順序：指定較小 tabOrder 的欄位，在頁面 /Annots 陣列中排在較前面", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "text", name: "second", rect: [72, 650, 200, 670], tabOrder: 2 });
    engine.addFormField(id, 0, { kind: "text", name: "first", rect: [72, 700, 200, 720], tabOrder: 1 });

    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    const annots = page.getObject().get("Annots");
    const names: string[] = [];
    for (let i = 0; i < annots.length; i++) names.push(annots.get(i).resolve().get("T").asString());
    expect(names).toEqual(["first", "second"]);
    expect(page.getObject().get("Tabs").asName()).toBe("A");
  });

  it("預設文字含中文時會內嵌可正確編碼中文的字型，存檔後讀回值不會變亂碼", () => {
    const { id } = engine.open(makePdf(1));
    engine.addFormField(id, 0, { kind: "text", name: "name", rect: [72, 700, 300, 730], defaultValue: "測試中文內容" });
    const bytes = engine.save(id);
    const page = reopenPage(bytes);
    expect(page.getWidgets()[0].getValue()).toBe("測試中文內容");
  });
});
