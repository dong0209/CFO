import { useState } from "react";
import type { MergeBookItem, MergeBookOptions } from "../../engine/types";
import { api } from "../../lib/api";
import { engine } from "../../lib/engine";
import { finishMergeBook, unlockLoop } from "../../state/actions";
import { Dialog, showModal } from "../Modal";

type Done = (value: void) => void;

/** 選擇要合併成冊的 PDF；受密碼保護的檔案會先要求輸入密碼（絕不悄悄略過），接著開啟排序與選項對話框。 */
export async function openMergeBook() {
  const files = await api().openFiles("pdf", true, "選擇要合併成冊的 PDF（下一步可調整順序與標題）");
  if (!files.length) return;
  const items: MergeBookItem[] = [];
  for (const file of files) {
    const probe = await engine.open(file.data);
    let password: string | null = null;
    if (probe.needsPassword) {
      password = await unlockLoop(probe.id, file.name);
      if (password === null) {
        await engine.close(probe.id);
        return;
      }
    }
    await engine.close(probe.id);
    items.push({ data: file.data, password, title: file.name.replace(/\.pdf$/i, "") });
  }
  await showModal<void>((done) => <MergeBookDialog items={items} done={done} />);
}

function MergeBookDialog({ items: initial, done }: { items: MergeBookItem[]; done: Done }) {
  const [items, setItems] = useState(initial);
  const [cover, setCover] = useState(false);
  const [coverTitle, setCoverTitle] = useState("");
  const [dividers, setDividers] = useState(true);
  const [toc, setToc] = useState(true);
  const [pageNumbers, setPageNumbers] = useState(true);

  const move = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[index], next[target]] = [next[target], next[index]];
    setItems(next);
  };

  const rename = (index: number, title: string) => {
    const next = [...items];
    next[index] = { ...next[index], title };
    setItems(next);
  };

  const remove = (index: number) => setItems(items.filter((_, i) => i !== index));

  const options: MergeBookOptions = { cover, coverTitle, dividers, toc, pageNumbers };

  return (
    <Dialog
      title="合併成冊"
      onCancel={() => done()}
      confirmText="合併"
      confirmDisabled={items.length < 1}
      onConfirm={() => {
        done();
        finishMergeBook(items, options);
      }}
      width={620}
    >
      <p className="hint">依下列順序合併；每個檔案原有的書籤會完整保留，降一層放在以標題命名的書籤底下。</p>
      <div className="redaction-list" style={{ maxHeight: 280 }}>
        {items.map((item, i) => (
          <div key={i} className="redaction-row">
            <span className="redaction-row-body" style={{ flex: 1 }}>
              <input value={item.title} onChange={(e) => rename(i, e.target.value)} style={{ width: "100%" }} />
            </span>
            <button onClick={() => move(i, -1)} disabled={i === 0} title="上移">▲</button>
            <button onClick={() => move(i, 1)} disabled={i === items.length - 1} title="下移">▼</button>
            <button onClick={() => remove(i)} title="移除">✕</button>
          </div>
        ))}
      </div>

      <label className="check">
        <input type="checkbox" checked={cover} onChange={(e) => setCover(e.target.checked)} />
        加入封面
      </label>
      {cover && (
        <label className="field">
          <span>封面標題</span>
          <input value={coverTitle} onChange={(e) => setCoverTitle(e.target.value)} placeholder="合併文件" />
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={dividers} onChange={(e) => setDividers(e.target.checked)} />
        每份文件前加入分隔頁（顯示標題）
      </label>
      <label className="check">
        <input type="checkbox" checked={toc} onChange={(e) => setToc(e.target.checked)} />
        自動產生目錄頁（可點擊跳轉；頁碼與頁底頁碼一致，項目過多時會自動增加目錄頁數）
      </label>
      <label className="check">
        <input type="checkbox" checked={pageNumbers} onChange={(e) => setPageNumbers(e.target.checked)} />
        加入連續頁碼（封面不編號）
      </label>
    </Dialog>
  );
}
