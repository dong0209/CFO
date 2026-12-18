import { Component, type ErrorInfo, type ReactNode } from "react";
import { api } from "../lib/api";

/** 把畫面錯誤寫進錯誤紀錄檔；寫入失敗（例如不在 Electron 內）時不再丟出新的錯誤。 */
export function reportError(kind: string, error: unknown) {
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  try {
    api()?.logError(kind, detail)?.catch(() => {});
  } catch {
    // 沒有可用的紀錄功能時略過
  }
}

interface Props {
  children: ReactNode;
  /** 子元件在顯示時丟出錯誤的回呼；提供時由呼叫端決定要怎麼收場（例如關掉出錯的對話框），不顯示整頁的錯誤畫面。 */
  onError?: (error: Error) => void;
}

interface State {
  error: Error | null;
}

/**
 * 畫面元件在顯示時丟出錯誤，React 預設會把整個畫面卸載（視窗內容整片消失，使用者以為程式當掉）。
 * 這裡攔下錯誤、寫進錯誤紀錄，並改顯示看得懂的說明與「重新載入畫面」按鈕。
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError("畫面元件錯誤", `${error.stack || error.message}\n${info.componentStack ?? ""}`);
    this.props.onError?.(error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.onError) return null;
    return (
      <div role="alert" style={{ padding: 32, fontFamily: "inherit" }}>
        <h2>畫面發生錯誤</h2>
        <p>PDF 編輯器的畫面遇到未預期的錯誤，已先攔下來，不會影響你電腦上的檔案。尚未儲存的修改可能無法保留。</p>
        <p className="warning">{error.message}</p>
        <p>
          <button onClick={() => window.location.reload()}>重新載入畫面</button>{" "}
          <button onClick={() => api().openLogFolder().catch(() => {})}>開啟錯誤紀錄資料夾</button>
        </p>
      </div>
    );
  }
}
