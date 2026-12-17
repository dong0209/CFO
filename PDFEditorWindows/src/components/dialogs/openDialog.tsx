import { activeTab } from "../../state/store";
import { showModal } from "../Modal";
import {
  AboutDialog, CompressDialog, ExportImagesDialog, MetadataDialog, OcrDialog, PageNumberDialog, PasswordDialog, ShortcutsDialog, SplitDialog, WatermarkDialog,
} from "./DocumentDialogs";
import { DigitalSignatureDialog } from "./DigitalSignatureDialog";
import { openSignatures } from "./SignatureDialog";
import { FormFieldDialog } from "./FormFieldDialog";
import { RedactionDialog } from "./RedactionDialog";
import { StampDialog } from "./StampDialog";
import { TableExtractDialog } from "./TableExtractDialog";

export type DialogName =
  | "watermark" | "page-numbers" | "password" | "compress" | "metadata" | "split" | "export-images" | "ocr" | "signatures" | "shortcuts" | "about"
  | "redaction-rules" | "stamps" | "table-extract" | "form-fields" | "digital-signature";

/** 以名稱開啟對話框（供選單、工具列與右鍵選單使用）。 */
export function openDialog(name: DialogName) {
  if (name === "signatures") return openSignatures();
  if (name === "shortcuts") return showModal<void>((done) => <ShortcutsDialog done={done} />);
  if (name === "about") return showModal<void>((done) => <AboutDialog done={done} />);
  const tab = activeTab();
  if (!tab) return;
  return showModal<void>((done) => {
    switch (name) {
      case "watermark": return <WatermarkDialog tab={tab} done={done} />;
      case "page-numbers": return <PageNumberDialog tab={tab} done={done} />;
      case "password": return <PasswordDialog tab={tab} done={done} />;
      case "compress": return <CompressDialog tab={tab} done={done} />;
      case "metadata": return <MetadataDialog tab={tab} done={done} />;
      case "split": return <SplitDialog tab={tab} done={done} />;
      case "export-images": return <ExportImagesDialog tab={tab} done={done} />;
      case "ocr": return <OcrDialog tab={tab} done={done} />;
      case "redaction-rules": return <RedactionDialog tab={tab} done={done} />;
      case "stamps": return <StampDialog tab={tab} done={done} />;
      case "table-extract": return <TableExtractDialog tab={tab} done={done} />;
      case "form-fields": return <FormFieldDialog tab={tab} done={done} />;
      case "digital-signature": return <DigitalSignatureDialog tab={tab} done={done} />;
    }
  });
}
