/**
 * `MascotPanel` 的接線測試。
 *
 * **為什麼現在才補**：P2 當初拒補的理由逐字是「production 端對 `src/core/` 目前零 import，
 * 此刻自己接線自己斷言，P4 把次序寫反時照樣會綠」。**P4 的串接碼現在存在了**，
 * 那個理由不成立 —— 而這支檔案是整條導播管線唯一的匯流處
 * （過濾 → 防洪 → 組句 → 播報全在同一個 effect 裡）。
 *
 * **只 mock 邊界**：`fetchPanelRules`、`fetchPanelHistory`（網路）與 `createSpeaker`（瀏覽器語音）。
 * `fetchPanelHistory` 預設讓它失敗 —— 既有測試因此走 ADR-006 決策 7 的降級路徑，也就是原本的
 * 「只顯示本分頁的播報」，斷言不必改；紀錄模式由檔尾的 ADR-006 測試另外驗。
 * `panelAlerts` / `dedup` / `severity` / `format` 全部跑真的 —— mock 掉它們就等於
 * 又回到「自己接線自己斷言」。
 */

import React from 'react';
import { render, act, waitFor, fireEvent } from '@testing-library/react';
import { LoadingState, PanelProps } from '@grafana/data';
// #100：編輯模式的新訊號走它的 memory history（jest 下不需要替身，見 useEditPanelParam.ts 檔頭）。
import { locationService } from '@grafana/runtime';

import { MascotPanel } from '../MascotPanel';
import type { MascotPanelOptions } from '../../panelOptions';
import type { BroadcastPlan } from '../../core/types';
import type { SpeakerEvents } from '../../speech/speaker';
import { fetchPanelRules } from '../../sources/rulesFetcher';
import { parseRulesResponse } from '../../sources/panelAlerts';
import { fetchPanelHistory } from '../../sources/historyFetcher';
import { csvCell } from '../../feed/feedCsv';
import { DiagnosticAvatar } from '../../avatar/DiagnosticAvatar';
import { SpriteController } from '../../avatar/SpriteController';
import {
  DOM_PROBE_RECHECK_MIN_INTERVAL_MS,
  DOM_PROBE_RETRY_INTERVAL_MS,
  DOM_PROBE_RETRY_LIMIT,
} from '../../dom/dashboardPanels';

jest.mock('../../sources/rulesFetcher', () => ({
  RULES_ENDPOINT: '/api/prometheus/grafana/api/v1/rules',
  fetchPanelRules: jest.fn(),
}));

/** F1：切到靜音時嘴型驅動要停 —— 包一層計數 stop()，其餘照實際行為跑。 */
const flapCalls = { stop: 0 };
jest.mock('../../avatar/flap', () => {
  const actual = jest.requireActual('../../avatar/flap');
  return {
    ...actual,
    createFlapDriver: (...args: unknown[]) => {
      const d = actual.createFlapDriver(...args);
      return {
        ...d,
        stop: () => {
          flapCalls.stop++;
          d.stop();
        },
      };
    },
  };
});

jest.mock('../../sources/historyFetcher', () => ({
  fetchPanelHistory: jest.fn(),
}));

/** createSpeaker 的攔截器：記下 enqueue 進來的 plan，並把 events 留給測試觸發。 */
const spoken: BroadcastPlan[] = [];
let capturedEvents: SpeakerEvents | undefined;
/** 語音開關的測試要看 unlock／stop 有沒有被呼叫。 */
const speakerCalls = { unlock: 0, stop: 0 };

jest.mock('../../speech/speaker', () => ({
  ...jest.requireActual('../../speech/speaker'),
  createSpeaker: jest.fn((_synth: unknown, opts: { events?: SpeakerEvents }) => {
    capturedEvents = opts?.events;
    return {
      enqueue: (plan: BroadcastPlan) => spoken.push(plan),
      pending: () => 0,
      unlock: () => {
        speakerCalls.unlock++;
      },
      stop: () => {
        speakerCalls.stop++;
      },
      dispose: () => {},
    };
  }),
}));

const mockedFetch = fetchPanelRules as unknown as jest.Mock;
const mockedHistory = fetchPanelHistory as unknown as jest.Mock;

const OPTIONS: MascotPanelOptions = {
  minSeverity: 'warning',
  repeatFiringMin: 0,
  fallbackSeverity: 'critical',
  alertLang: 'zh',
  enableTTS: true,
  ttsVoice: '',
  ttsPitch: 1,
  ttsRate: 1,
  ttsEndpoint: '',
  ttsTimeoutSec: 30,
  directionsImgUrl: '',
  reactionsImgUrl: '',
};

function props(over: {
  state?: LoadingState;
  alertState?: unknown;
  options?: Partial<MascotPanelOptions>;
  timeRange?: unknown;
  /**
   * `data.request`（#81）。**預設整個欄位不存在** —— 這正是真實部署裡會發生的情形
   * （12.3.x 的 dashboard uid 那次踩過同一個欄位），所以既有的每一支測試都在
   * 「request 缺席」的狀態下跑，一行都不必改。編輯模式的那幾支自己傳 `{ app: … }`。
   */
  request?: unknown;
}): PanelProps<MascotPanelOptions> {
  return {
    id: 7,
    width: 600,
    height: 400,
    options: { ...OPTIONS, ...over.options },
    data: {
      state: over.state ?? LoadingState.Done,
      series: [],
      timeRange: over.timeRange ?? {},
      ...(over.alertState === undefined ? {} : { alertState: over.alertState }),
      ...(over.request === undefined ? {} : { request: over.request }),
    },
  } as unknown as PanelProps<MascotPanelOptions>;
}

const ALERTING = { state: 'alerting', panelId: 7, dashboardUID: 'dash-1' };
const PENDING = { state: 'pending', panelId: 7, dashboardUID: 'dash-1' };
const OK = { state: 'ok', panelId: 7, dashboardUID: 'dash-1' };

beforeEach(() => {
  spoken.length = 0;
  capturedEvents = undefined;
  speakerCalls.unlock = 0;
  speakerCalls.stop = 0;
  flapCalls.stop = 0;
  try {
    window.localStorage.clear();
  } catch {
    /* jsdom 一定有 localStorage；保險起見 */
  }
  mockedFetch.mockReset();
  mockedHistory.mockReset();
  mockedHistory.mockRejectedValue(new Error('history not mocked in this test'));
  // speaker effect 的守門是 `!window.speechSynthesis`，mock 掉 createSpeaker 也繞不過它。
  Object.defineProperty(window, 'speechSynthesis', { value: {}, configurable: true });
});

/** 等導播 effect 的 async 鏈跑完。 */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

test('(a) data.state !== Done 時完全不評估 —— 空 series 會被讀成「全部恢復」', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical' }]);
  render(<MascotPanel {...props({ state: LoadingState.Loading, alertState: ALERTING })} />);
  await settle();

  // 這條守門擋的是 pull 模型最容易踩的誤報：載入中 data.series 是空的，
  // 在 threshold 路徑上會被讀成「全部回到 base step」→ 對每個 episode 送 resolved
  // → 資料庫連不上竟然播「告警已恢復」。
  expect(mockedFetch).not.toHaveBeenCalled();
  expect(spoken).toHaveLength(0);
});

test('(b) 次序是 過濾 → 防洪 → 組句，且 resolved 不受 minSeverity 門檻影響', async () => {
  mockedFetch.mockResolvedValue([
    { alertname: 'DiskWarn', severity: 'warning', summary: '磁碟快滿', value: 91 },
    { alertname: 'Chatter', severity: 'info', summary: '有點吵' },
  ]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));

  // 過濾：minSeverity = warning，info 那則不該進來
  expect(spoken.map((p) => p.text).join(' ')).toContain('磁碟');
  expect(spoken.map((p) => p.text).join(' ')).not.toContain('有點吵');
  // 組句在最後：拿到的是 BroadcastPlan 不是 ParsedAlert
  expect(spoken[0]).toHaveProperty('emotion');
  expect(spoken[0]!.emotion).toBe('warning');
  const afterFirst = spoken.length;

  // 防洪：同一個 alertState 再評估一次，repeatFiringMin = 0 → 永不重播
  view.rerender(<MascotPanel {...props({ alertState: { ...ALERTING } })} />);
  await settle();
  expect(spoken).toHaveLength(afterFirst);

  // resolved 不受門檻影響：把 minSeverity 調高到 critical 之後才恢復。
  // 那則 warning 已經播過 firing，就該播恢復 —— 這正是 `status === 'firing' &&`
  // 這個前綴存在的理由，拿掉它會讓「播了警告卻永遠不播恢復」。
  view.rerender(<MascotPanel {...props({ alertState: OK, options: { minSeverity: 'critical' } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(afterFirst));
  expect(spoken[spoken.length - 1]!.emotion).toBe('resolved');
});

test('(c) onStart 用的是正在念的那一則的 emotion，不是 plans[0]', async () => {
  mockedFetch.mockResolvedValue([
    { alertname: 'A', severity: 'warning', summary: '先來的' },
    { alertname: 'B', severity: 'critical', summary: '後來的' },
  ]);
  const setEmotion = jest.spyOn(SpriteController.prototype, 'setEmotion');

  render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBe(2));
  setEmotion.mockClear();

  // 模擬佇列念到第二則。先前寫成 `onStart: () => {}` 把 plan 丟掉，
  // 結果一批三則時臉會定在 plans[0] 的情緒長達 42 秒（語速 5.6 字/秒、一則約 14 秒）。
  const second = spoken.find((p) => p.emotion === 'critical')!;
  act(() => {
    capturedEvents?.onStart?.(second);
  });
  expect(setEmotion).toHaveBeenCalledWith('critical');

  const first = spoken.find((p) => p.emotion === 'warning')!;
  act(() => {
    capturedEvents?.onStart?.(first);
  });
  expect(setEmotion).toHaveBeenLastCalledWith('warning');
  setEmotion.mockRestore();
});

// ---------------------------------------------------------------------------
// A1-2：pending 反應與觀測出口
// ---------------------------------------------------------------------------

test('pending：calm 且未播報時顯示，播報中不顯示，離開即清除', async () => {
  mockedFetch.mockResolvedValue([]);
  const setReaction = jest.spyOn(SpriteController.prototype, 'setReaction');

  const view = render(<MascotPanel {...props({ alertState: PENDING })} />);
  await settle();
  // ⚠️ 這條**不得**繞經 panelAlerts.evaluate —— 它對 pending 回 [] 是正確行為，
  // pending 是表情不是播報。所以 fetchRules 一次都不該被呼叫。
  expect(mockedFetch).not.toHaveBeenCalled();
  expect(setReaction).toHaveBeenLastCalledWith('pending');

  // 播報中不顯示：情緒仍是 calm，變的只有 speaking —— 刻意用 calm 的 plan 隔離出這一個條件
  setReaction.mockClear();
  act(() => {
    capturedEvents?.onStart?.({ text: '測試', emotion: 'calm' } as BroadcastPlan);
  });
  expect(setReaction).toHaveBeenLastCalledWith(null);

  // 播完回來
  setReaction.mockClear();
  act(() => {
    capturedEvents?.onEnd?.({ text: '測試', emotion: 'calm' } as BroadcastPlan);
  });
  expect(setReaction).toHaveBeenLastCalledWith('pending');

  // 離開 pending 即清除
  setReaction.mockClear();
  view.rerender(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  expect(setReaction).toHaveBeenLastCalledWith(null);
  setReaction.mockRestore();
});

test('pending：依賴變了但顯示條件沒變時不碰 setReaction —— 否則會掃掉 click 反應', async () => {
  mockedFetch.mockResolvedValue([]);
  const setReaction = jest.spyOn(SpriteController.prototype, 'setReaction');

  render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  setReaction.mockClear();

  // ⚠️ 這條測試的第一版是「同樣的 alertState 再 rerender 三次」，**那沒有分辨力** ——
  // `rawAlertState` 還是同一個字串，effect 的依賴根本沒變，有沒有轉換守門都不會被呼叫。
  // 真正會出事的是「依賴變了、但顯示條件從頭到尾都是 false」：
  // 情緒與 speaking 都動了，而 pending 一直不該顯示。沒有守門的話這裡會吐一次
  // `setReaction(null)`，正好把使用者剛點下去、還在 420ms 內的 click 反應掃掉。
  act(() => {
    capturedEvents?.onStart?.({ text: 'x', emotion: 'critical' } as BroadcastPlan);
  });
  await settle();
  expect(setReaction).not.toHaveBeenCalled();
  setReaction.mockRestore();
});

test('觀測出口：chip 顯示 alertState.state 的原值', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: PENDING })} />);
  await settle();
  expect(view.getByTestId('alert-state-chip').textContent).toContain('pending');

  view.rerender(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  expect(view.getByTestId('alert-state-chip').textContent).toContain('ok');

  // alertState 不存在時顯示 — 而不是消失。它是黏著的、永不回 undefined，
  // 所以「看到 —」本身就是「這個 dashboard 的四個前置條件沒滿足」的訊號。
  view.rerender(<MascotPanel {...props({})} />);
  await settle();
  expect(view.getByTestId('alert-state-chip').textContent).toContain('—');
});

test('click 結束後若 pending 仍成立，必須回到 pending 而不是 null', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const setReaction = jest.spyOn(SpriteController.prototype, 'setReaction');
  try {
    const view = render(<MascotPanel {...props({ alertState: PENDING })} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(setReaction).toHaveBeenLastCalledWith('pending');

    // 點一下 panel。在 jsdom 裡看不到其他 panel，所以走的是降級路徑 —— 一樣會觸發 click 回饋。
    setReaction.mockClear();
    const host = view.getByTestId('mascot-stage');
    await act(async () => {
      host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    });
    expect(setReaction).toHaveBeenLastCalledWith('click');

    // ⚠️ 420ms 後**必須回到 pending**，不是 null。
    // 先前 click 的計時器無條件送 setReaction(null)，而 pending 那邊的守門旗標
    // 還記著「已顯示」，依賴不變就不會再送一次 —— pending 從此永久消失。
    setReaction.mockClear();
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
    expect(setReaction).toHaveBeenLastCalledWith('pending');
  } finally {
    setReaction.mockRestore();
    jest.useRealTimers();
  }
});

test('StrictMode 重複 mount 時，真正在畫面上的那個 avatar 收得到 pending', async () => {
  mockedFetch.mockResolvedValue([]);
  const setReaction = jest.spyOn(SpriteController.prototype, 'setReaction');
  const disposed: SpriteController[] = [];
  const origDispose = SpriteController.prototype.dispose;
  jest.spyOn(SpriteController.prototype, 'dispose').mockImplementation(function (this: SpriteController) {
    disposed.push(this);
    return origDispose.call(this);
  });
  try {
    render(
      <React.StrictMode>
        <MascotPanel {...props({ alertState: PENDING })} />
      </React.StrictMode>
    );
    await act(async () => {
      await Promise.resolve();
    });
    // StrictMode 下第一個 avatar 會被 dispose。收到 'pending' 的那一次，
    // 呼叫者不得是已經 dispose 掉的那一個 —— 先前守門旗標不隨 cleanup 重置，
    // 於是第二個（真正在畫面上的）永遠停在 null。
    const pendingCalls = setReaction.mock.contexts.filter((_, i) => setReaction.mock.calls[i]![0] === 'pending');
    expect(pendingCalls.length).toBeGreaterThan(0);
    const live = pendingCalls.filter((c) => !disposed.includes(c as SpriteController));
    expect(live.length).toBeGreaterThan(0);
  } finally {
    jest.restoreAllMocks();
  }
});

/**
 * 迴歸：一次來多則時，**播報順序必須是時間順序**，而 feed 是新的在上。
 *
 * ⚠️ 原本寫的是 `setFeed((prev) => [...plans.reverse(), ...prev])` ——
 * `reverse()` 就地改動陣列，而它後面兩處都讀同一個 `plans`：
 *   1. `setEmotion(plans[0])` 拿到的是**最後**一則的情緒而不是第一則；
 *   2. `sp.enqueue()` 的迴圈照**反序**播報。
 * 而且它在 setState 的 updater 裡，StrictMode 的雙呼叫會反轉兩次而抵銷 ——
 * 開發模式與正式模式的 feed 順序不一樣，是最難查的那種。
 */
test('一次來多則時播報照時間順序，且 feed 是新的在上', async () => {
  mockedFetch.mockResolvedValue([
    { alertname: 'First', severity: 'critical', summary: '第一則', value: 1 },
    { alertname: 'Second', severity: 'warning', summary: '第二則', value: 2 },
  ]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThanOrEqual(2));

  // 播報照來的順序，不是反序
  const texts = spoken.map((p) => p.text);
  const iFirst = texts.findIndex((t) => t.includes('第一則'));
  const iSecond = texts.findIndex((t) => t.includes('第二則'));
  expect(iFirst).toBeGreaterThanOrEqual(0);
  expect(iSecond).toBeGreaterThanOrEqual(0);
  expect(iFirst).toBeLessThan(iSecond);

  // feed 是新的在上 —— 最後一則排在最前
  const feedText = view.container.textContent ?? '';
  expect(feedText).toContain('第一則');
  expect(feedText).toContain('第二則');
  expect(feedText.indexOf('第二則')).toBeLessThan(feedText.indexOf('第一則'));
});

/**
 * 同一件事的 StrictMode 面。
 *
 * ⚠️ 上一條測不到 `plans.reverse()` 的就地改動 —— `setFeed` 的 updater 是**惰性**的，
 * React 可能在後續 render 才執行它，那時 enqueue 早就跑完了，於是播報順序「碰巧」是對的。
 * 真正看得見差異的是 StrictMode：updater 被呼叫兩次 → 反轉兩次 → 抵銷，
 * feed 變成舊的在上，而正式模式是新的在上。**開發與正式行為不一致**，最難查的那種。
 */
test('StrictMode 下 feed 順序必須與正式模式相同（updater 不得就地改動）', async () => {
  mockedFetch.mockResolvedValue([
    { alertname: 'First', severity: 'critical', summary: '第一則', value: 1 },
    { alertname: 'Second', severity: 'warning', summary: '第二則', value: 2 },
  ]);

  const view = render(
    <React.StrictMode>
      <MascotPanel {...props({ alertState: ALERTING })} />
    </React.StrictMode>
  );
  await waitFor(() => expect(view.container.textContent ?? '').toContain('第二則'));

  const feedText = view.container.textContent ?? '';
  expect(feedText.indexOf('第二則')).toBeLessThan(feedText.indexOf('第一則'));
});

/**
 * 改選項不得讓 source 與 dedup 的生命週期分岔 —— 分岔的後果是**永久靜音**。
 *
 * 缺陷長這樣（2026-09-28 全專案複審抓到，實際存在於 `630cd81`）：
 * source 的 deps 是 `[id, fallbackSeverity]`、dedup 的是 `[repeatFiringMin]`。
 * 改 `fallbackSeverity` 於是**只**重建 source：`episodes` 清空，而 `lastFiring` 還記得。
 * 接著告警恢復 → `resolvedAll()` 對著空的 episodes 迭代 → 不播 resolved、key 不刪；
 * 再次 firing → 預設窗是 `Infinity` → `t - last < Infinity` 恆真 → **從此再也不出聲**，
 * 而且不留任何錯誤訊息、UI 上沒有任何跡象。
 *
 * 這支測試把那四步逐一走過。對著舊實作跑，第 3 步與第 4 步都會停在 0 則。
 */
test('改 fallbackSeverity 之後，恢復與再次 firing 都還播得出來（source/dedup 生命週期一致）', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: 'CPU 過高', value: 93 }]);

  // 1) 先燒起來，播一則 firing。
  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  const afterFiring = spoken.length;
  expect(spoken[spoken.length - 1]!.emotion).toBe('critical');

  // 2) **在同一次 rerender 裡**改選項並恢復。
  //    這一步的寫法很要緊：如果先用 ALERTING 重繪一次再恢復，
  //    那次 evaluate 會把 episodes 重新填回去，缺陷就被治好了、測試也就白寫。
  //    （我第一版正是這樣寫的，對著舊實作跑**是綠的**。）
  //    真實情境是選項改動與告警恢復落在同一個 refresh 週期內。
  view.rerender(<MascotPanel {...props({ alertState: OK, options: { fallbackSeverity: 'warning' } })} />);

  // 3) 必須播得出「已恢復」。舊實作在這裡對著空的 episodes 迭代 → 靜默。
  await waitFor(() => expect(spoken.length).toBeGreaterThan(afterFiring));
  expect(spoken[spoken.length - 1]!.emotion).toBe('resolved');
  const afterResolved = spoken.length;

  // 4) 再燒一次 —— 必須再播一則。舊實作在這裡永久靜音。
  view.rerender(<MascotPanel {...props({ alertState: { ...ALERTING }, options: { fallbackSeverity: 'warning' } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(afterResolved));
  expect(spoken[spoken.length - 1]!.emotion).toBe('critical');
});

/**
 * repeatFiringMin 的接線：換窗必須「生效」且「不重建」。
 * 2026-09-29 變異測試抓到這條接線整個無法失敗：把 setWindow effect 清空、
 * 或把 dedup 建立 effect 的 deps 改回 [id, repeatFiringMin]（重建式 —— setWindow
 * 存在的唯一理由就是取代它），78/78 都全綠。這一條同時殺兩個變異體。
 */
test('改 repeatFiringMin：不重播目前告警（不重建），但新窗真的生效（setWindow 不是空殼）', async () => {
  jest.useFakeTimers();
  try {
    jest.setSystemTime(1_000_000);
    mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '高', value: 95 }]);
    const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
    await settle();
    expect(spoken).toHaveLength(1);

    // 換窗（0 → 1 分鐘）。重建式實作會把 lastFiring 清掉 → 這裡立刻重播。
    view.rerender(<MascotPanel {...props({ alertState: { ...ALERTING }, options: { repeatFiringMin: 1 } })} />);
    await settle();
    expect(spoken).toHaveLength(1);

    // 61 秒後：60 秒的新窗已過 → 必須重播。setWindow 若是空殼，窗仍是
    // Infinity（repeatFiringMin: 0 的初始值）→ 永不重播 → 這裡抓到。
    jest.setSystemTime(1_000_000 + 61_000);
    view.rerender(<MascotPanel {...props({ alertState: { ...ALERTING }, options: { repeatFiringMin: 1 } })} />);
    await settle();
    expect(spoken).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});

/**
 * fallbackSeverity 的接線：改選項後，「新建立」的降級 episode 必須用新值。
 * 同一輪變異測試：把 fallbackSeverityRef 的同步賦值拿掉，78/78 全綠 ——
 * 永久靜音測試只驗了「改選項後管線還活著」，沒驗「改後的值真的被用到」。
 */
test('改 fallbackSeverity 後，新的降級 episode 用新值（ref 同步不是裝飾）', async () => {
  mockedFetch.mockRejectedValue(new Error('rules endpoint down')); // 走降級路徑
  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBe(1));
  expect(spoken[0]!.emotion).toBe('critical'); // 預設 fallbackSeverity

  // 恢復（episode 結清、fingerprint 忘掉），然後改選項再燒。
  view.rerender(<MascotPanel {...props({ alertState: OK })} />);
  await waitFor(() => expect(spoken.length).toBe(2));
  expect(spoken[1]!.emotion).toBe('resolved');

  view.rerender(<MascotPanel {...props({ alertState: { ...ALERTING }, options: { fallbackSeverity: 'warning' } })} />);
  await waitFor(() => expect(spoken.length).toBe(3));
  // ref 同步拿掉的話，這裡讀到的是掛載時捕捉的 'critical'。
  expect(spoken[2]!.emotion).toBe('warning');
});

/**
 * Grafana 12.3.x 的 alertState 沒有 dashboardUID（欄位叫 dashboardId、是數字 id）。
 * 2026-10-01 在 12.3.0 / 12.3.11 實測：plugin 會載入，但 rules 查詢被跳過，
 * 念出來的是泛用的「告警」—— 規則名、數值都沒了，嚴重度一律用 fallback。
 * dashboard uid 改由公開型別的 data.request.dashboardUID 後備。
 */
test('alertState 沒有 dashboardUID（Grafana 12.3.x 的形狀）時，改用 data.request.dashboardUID 查規則', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'PocAlwaysFiring', severity: 'critical', summary: '恆定', value: 1 }]);
  const legacyAlertState = { state: 'alerting', id: 3, panelId: 7, dashboardId: 42 }; // 12.3.x 的實際形狀
  const p = props({ alertState: legacyAlertState });
  (p.data as unknown as { request: { dashboardUID: string } }).request = { dashboardUID: 'dash-1' };
  render(<MascotPanel {...p} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(mockedFetch).toHaveBeenCalledWith('dash-1', 7);
  // 沒有後備時這裡會是泛用降級句「告警」，不是規則名。
  expect(spoken[0]!.text).toContain('PocAlwaysFiring');
});

// ---------------------------------------------------------------------------
// B2-7 / B2-8：SpriteController 的接線
// ---------------------------------------------------------------------------

/**
 * jsdom 不解碼圖（`Image` 沒有 decode、也不觸發 load/error），所以預設情況下 sprite 永遠停在
 * loading —— 上面那些測試正是靠這一點安全地建構 SpriteController。要走完載入路徑時才換成這個假的：
 * src 含 `broken` → 解碼失敗；含 `small` → 1152²（與內建的 1536² 對不上）；其餘 1536²。
 */
function installFakeImage() {
  const original = window.Image;
  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    decoding = 'auto';
    naturalWidth = 0;
    naturalHeight = 0;
    src = '';
    decode() {
      if (this.src.includes('broken')) {
        return Promise.reject(new Error('EncodingError'));
      }
      const side = this.src.includes('small') ? 1152 : 1536;
      this.naturalWidth = side;
      this.naturalHeight = side;
      return Promise.resolve();
    }
  }
  Object.defineProperty(window, 'Image', { value: FakeImage, configurable: true, writable: true });
  return () => Object.defineProperty(window, 'Image', { value: original, configurable: true, writable: true });
}

test('side < 128 掛 DiagnosticAvatar、≥ 128 掛 SpriteController；跨過門檻時換實作並補送目前狀態', async () => {
  mockedFetch.mockResolvedValue([]);
  const diagReaction = jest.spyOn(DiagnosticAvatar.prototype, 'setReaction');
  const diagEmotion = jest.spyOn(DiagnosticAvatar.prototype, 'setEmotion');
  const diagSpeaking = jest.spyOn(DiagnosticAvatar.prototype, 'setSpeaking');
  const spriteReaction = jest.spyOn(SpriteController.prototype, 'setReaction');
  try {
    // width 200 → side = floor(min(200 × 0.42, 400 × 0.8)) = 84 < 128（SP-1.8）
    const view = render(<MascotPanel {...props({ alertState: PENDING })} width={200} />);
    await settle();
    const stage = view.getByTestId('mascot-stage');
    expect(stage.querySelector('[data-layer]')).toBeNull();
    expect(diagReaction).toHaveBeenLastCalledWith('pending');

    // 放大到 600 → side 252。反應層 effect 的依賴沒變（還是 pending、calm、未播報），
    // 不會重跑 —— 新的 avatar 必須由 mount effect 補送，否則 pending 會從畫面上消失。
    view.rerender(<MascotPanel {...props({ alertState: PENDING })} />);
    await settle();
    expect(stage.querySelector('[data-layer="base"]')).not.toBeNull();
    expect(spriteReaction).toHaveBeenLastCalledWith('pending');

    // 播報中縮回 84：情緒與「正在講話」也要補給新掛上的 DiagnosticAvatar。
    act(() => {
      capturedEvents?.onStart?.({ text: 'x', emotion: 'critical' } as BroadcastPlan);
    });
    diagEmotion.mockClear();
    diagSpeaking.mockClear();
    view.rerender(<MascotPanel {...props({ alertState: PENDING })} width={200} />);
    await settle();
    expect(stage.querySelector('[data-layer]')).toBeNull();
    expect(diagEmotion).toHaveBeenLastCalledWith('critical');
    expect(diagSpeaking).toHaveBeenLastCalledWith(true);
  } finally {
    jest.restoreAllMocks();
  }
});

test('部位動畫的接線：內建圖掛部位層；自訂精靈圖 URL → 不掛（尾巴與噴水關閉）', async () => {
  mockedFetch.mockResolvedValue([]);
  const restoreImage = installFakeImage();
  try {
    const view = render(<MascotPanel {...props({})} />);
    const stage = view.getByTestId('mascot-stage');
    const tail = () => stage.querySelector<HTMLElement>('[data-layer="tail"]');
    await waitFor(() => expect(tail()?.style.backgroundImage).toContain('sprite-sheet-stub.png'));

    view.rerender(<MascotPanel {...props({ options: { reactionsImgUrl: 'my-r.png' } })} />);
    await waitFor(() =>
      expect(stage.querySelector<HTMLElement>('[data-layer="expr"]')?.style.backgroundImage).toContain('my-r.png')
    );
    expect(tail()).toBeNull();
  } finally {
    restoreImage();
  }
});

test('B2-8 三條路徑：留空用內建圖；相對路徑原樣使用並標「自訂圖，對齊未驗證」；壞路徑走 onerror 退回 DiagnosticAvatar 並顯示原因', async () => {
  mockedFetch.mockResolvedValue([]);
  const restoreImage = installFakeImage();
  try {
    const view = render(<MascotPanel {...props({})} />);
    const stage = view.getByTestId('mascot-stage');
    const base = () => stage.querySelector<HTMLElement>('[data-layer="base"]');

    // 1) 留空 → spriteAssets 的 import 值（jest 下是 fileMock 的字串）。
    await waitFor(() => expect(base()?.style.backgroundImage).toContain('sprite-sheet-stub.png'));
    expect(view.queryByTestId('sprite-custom-chip')).toBeNull();
    expect(view.queryByTestId('sprite-fault-chip')).toBeNull();

    // 2) 相對路徑 → 原樣交給 CSS，並標示未經驗證（SP-7.16）。
    const rel = 'public/plugins/augur-mascot-panel/img/my-directions.png';
    view.rerender(<MascotPanel {...props({ options: { directionsImgUrl: rel } })} />);
    await waitFor(() => expect(base()?.style.backgroundImage).toContain(rel));
    expect(view.getByTestId('sprite-custom-chip').textContent).toBe('自訂圖，對齊未驗證');

    // 3) 壞路徑 → onerror → DiagnosticAvatar 接手，原因寫在畫面上（SP-8.7 第 2 條）。
    view.rerender(<MascotPanel {...props({ options: { directionsImgUrl: 'https://broken.example/d.png' } })} />);
    await waitFor(() => expect(view.getByTestId('sprite-fault-chip').textContent).toContain('directions'));
    expect(view.getByTestId('sprite-fault-chip').textContent).toContain('精靈圖停用');
    expect(stage.querySelector('[data-layer]')).toBeNull();
    expect(stage.childElementCount).toBe(1);
    expect(view.queryByTestId('sprite-custom-chip')).toBeNull();

    // 失敗綁在那組 URL 上：改回留空，sprite 重新上場、原因消失。
    view.rerender(<MascotPanel {...props({})} />);
    await waitFor(() => expect(base()).not.toBeNull());
    expect(view.queryByTestId('sprite-fault-chip')).toBeNull();
  } finally {
    restoreImage();
  }
});

test('兩張圖尺寸不一致：sprite 留著（只剩視線層），顯示「部分停用」而不是退回 DiagnosticAvatar', async () => {
  mockedFetch.mockResolvedValue([]);
  const restoreImage = installFakeImage();
  try {
    const view = render(
      <MascotPanel {...props({ options: { reactionsImgUrl: 'https://cdn.example/small-r.png' } })} />
    );
    await waitFor(() => expect(view.getByTestId('sprite-fault-chip').textContent).toContain('部分停用'));
    const stage = view.getByTestId('mascot-stage');
    expect(stage.querySelector<HTMLElement>('[data-layer="base"]')!.style.display).not.toBe('none');
    expect(stage.querySelector<HTMLElement>('[data-layer="expr"]')!.style.backgroundImage).toBe('');
  } finally {
    restoreImage();
  }
});

// ---------------------------------------------------------------------------
// PR #8 複審：換 avatar 時要帶過去的狀態
// ---------------------------------------------------------------------------

test('點擊後 420ms 內換 avatar：click 照樣在 420ms 後結束、回到 pending（不得卡在 click）', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const diagReaction = jest.spyOn(DiagnosticAvatar.prototype, 'setReaction');
  try {
    const view = render(<MascotPanel {...props({ alertState: PENDING })} />);
    await settle();
    const stage = view.getByTestId('mascot-stage');
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    // 點擊進行中縮到 84px → 換成 DiagnosticAvatar。先前 avatar effect 的 cleanup 會清掉
    // click 計時器（那是 clicking 翻回 false 的唯一途徑），而這個 effect 換 avatar 時也會跑。
    view.rerender(<MascotPanel {...props({ alertState: PENDING })} width={200} />);
    await settle();
    expect(stage.querySelector('[data-layer]')).toBeNull();
    expect(diagReaction).toHaveBeenLastCalledWith('click');

    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(diagReaction).toHaveBeenLastCalledWith('pending');
  } finally {
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('420ms 內連點：每一下都重送 click，第二下之後的 420ms 仍看得到點擊格（SP-8.12）', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const restoreImage = installFakeImage();
  const spriteReaction = jest.spyOn(SpriteController.prototype, 'setReaction');
  try {
    const view = render(<MascotPanel {...props({})} />);
    // 走完假 Image 的 decode → ready（微任務，fake timers 不影響）。
    for (let i = 0; i < 10; i++) {
      await settle();
    }
    const stage = view.getByTestId('mascot-stage');
    const expr = () => stage.querySelector<HTMLElement>('[data-layer="expr"]')!;
    const click = () =>
      act(async () => {
        stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
      });
    spriteReaction.mockClear();

    await click();
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await click();
    // 先前第二下是 setClicking(true) 的同值更新，反應層不重跑 —— SpriteController 只收到一次
    // 'click'，它自己的 420ms 從第一下算起，t=420 起點擊格就消失了。
    expect(spriteReaction.mock.calls.filter((c) => c[0] === 'click')).toHaveLength(2);
    await act(async () => {
      jest.advanceTimersByTime(400); // t = 700
    });
    expect(expr().style.display).not.toBe('none');
    expect(expr().style.backgroundPosition).toBe('0% 0%');

    await act(async () => {
      jest.advanceTimersByTime(100); // t = 800，第二下的 420ms 已過
    });
    expect(spriteReaction).toHaveBeenLastCalledWith(null);
  } finally {
    jest.restoreAllMocks();
    restoreImage();
    jest.useRealTimers();
  }
});

test('跨過 128px 換 avatar 時補送視線格（不回中央）', async () => {
  mockedFetch.mockResolvedValue([]);
  const spriteGaze = jest.spyOn(SpriteController.prototype, 'setGaze');
  const diagGaze = jest.spyOn(DiagnosticAvatar.prototype, 'setGaze');
  try {
    const view = render(<MascotPanel {...props({})} />);
    await settle();
    const stage = view.getByTestId('mascot-stage');
    jest.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 252,
      height: 252,
      right: 252,
      bottom: 252,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    // 游標在右下遠處 → 視線格 8。
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 900, clientY: 900 }));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    });
    expect(spriteGaze).toHaveBeenLastCalledWith(8);

    // 縮到 84px：新掛上的 DiagnosticAvatar 預設看中央。游標沒動 → pointermove 不會再來，
    // 不補送的話視線就停在中央，直到游標換格。
    diagGaze.mockClear();
    view.rerender(<MascotPanel {...props({})} width={200} />);
    await settle();
    expect(diagGaze).toHaveBeenLastCalledWith(8);
  } finally {
    jest.restoreAllMocks();
  }
});

test('游標停在角色額頭上不轉頭：視線原點是臉中心，不是 stage 中心', async () => {
  mockedFetch.mockResolvedValue([]);
  const spriteGaze = jest.spyOn(SpriteController.prototype, 'setGaze');
  try {
    const view = render(<MascotPanel {...props({})} />);
    await settle();
    const stage = view.getByTestId('mascot-stage');
    jest.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 252,
      height: 252,
      right: 252,
      bottom: 252,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    spriteGaze.mockClear();
    // 瀏海下的額頭：x 0.4、y 0.255。以 stage 中心為原點時離中心 0.265·side > dead zone 0.25 → 往上看。
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 0.4 * 252, clientY: 0.255 * 252 }));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    });
    expect(spriteGaze).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
  }
});

test('試聽：用目前的設定念一句固定的話；聲線名稱顯示在畫面上（onVoice 回報）', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ options: { ttsPitch: 1.6 } })} />);
  await settle();
  expect(view.getByTestId('voice-chip').textContent).toBe('聲線：引擎預設');
  act(() => {
    capturedEvents?.onVoice?.('Microsoft Zhiwei - Chinese (Traditional, Taiwan)');
  });
  expect(view.getByTestId('voice-chip').textContent).toBe('聲線：Microsoft Zhiwei - Chinese (Traditional, Taiwan)');

  await act(async () => {
    view.getByTestId('tts-preview').click();
  });
  expect(spoken.at(-1)).toMatchObject({ name: 'preview', emotion: 'calm' });
});

test('音高與語速傳得進播報器', async () => {
  mockedFetch.mockResolvedValue([]);
  const { createSpeaker } = jest.requireMock('../../speech/speaker') as { createSpeaker: jest.Mock };
  createSpeaker.mockClear();
  render(<MascotPanel {...props({ options: { ttsPitch: 1.5, ttsRate: 0.8 } })} />);
  await settle();
  expect(createSpeaker.mock.calls.at(-1)![1]).toMatchObject({ pitch: 1.5, rate: 0.8 });
});

test('填了外部語音網址：聲線標籤寫明走外部服務；服務不可用時那一則交給 Web Speech（ADR-005）', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ options: { ttsEndpoint: 'http://gpu.local:8090' } })} />);
  await settle();
  expect(view.getByTestId('voice-chip').textContent).toBe('聲線：外部語音（gpu.local:8090）');
  // jsdom 沒有 fetch／AudioContext —— 正好是「服務不可用」：試聽那一則要落到 Web Speech（mock 的 createSpeaker）。
  await act(async () => {
    view.getByTestId('tts-preview').click();
  });
  await settle();
  expect(spoken.at(-1)).toMatchObject({ name: 'preview' });
  expect(view.getByTestId('voice-chip').textContent).toContain('已降級');
});

test('播報中改語音選項（播報器重建）：被 dispose 的那一則不會再回報，speaking 要在 cleanup 歸零（複審 F1）', async () => {
  mockedFetch.mockResolvedValue([]);
  const setReaction = jest.spyOn(SpriteController.prototype, 'setReaction');
  const view = render(<MascotPanel {...props({ alertState: PENDING })} />);
  await settle();
  act(() => {
    capturedEvents?.onStart?.({ text: '測試', emotion: 'calm' } as BroadcastPlan);
  });
  expect(setReaction).toHaveBeenLastCalledWith(null);

  // 不送 onEnd／onError —— 外部語音的世代檢查會把被 dispose 那一則的回呼吞掉。
  setReaction.mockClear();
  view.rerender(<MascotPanel {...props({ alertState: PENDING, options: { ttsRate: 1.3 } })} />);
  await settle();
  // speaking 沒歸零的話 pending 表情會一直被壓住。
  expect(setReaction).toHaveBeenLastCalledWith('pending');
  setReaction.mockRestore();
});

// ─── ADR-006：播報紀錄 ─────────────────────────────────────────────────────────

/** 12.4.12 實測形狀的一筆狀態歷史（ADR-006 V-2）。 */
function histAnn(over: Record<string, unknown> = {}) {
  return {
    id: 11,
    alertName: 'MerakContainerMemoryHigh',
    prevState: 'Normal',
    newState: 'Alerting',
    time: Date.UTC(2026, 9, 13, 9, 0, 0),
    text: 'MerakContainerMemoryHigh {alertname=MerakContainerMemoryHigh, container=app, pod=api-7f9c, severity=warning} - A=0.93, B=0.93',
    data: { values: { A: 0.93, B: 0.93 } },
    ...over,
  };
}

const HIST_TEMPLATES = new Map([
  ['MerakContainerMemoryHigh', { severity: 'warning', summary: '{{ $labels.pod }} 記憶體過高' }],
  ['DiskFull', { severity: 'critical', summary: '{{ $labels.pod }} 磁碟滿了' }],
]);

test('ADR-006：讀得到歷史時 feed 顯示紀錄，而且紀錄一句都不念', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  await waitFor(() =>
    expect(view.container.textContent).toContain('偵測到告警：MerakContainerMemoryHigh，嚴重度 warning，目前數值 0.93，api-7f9c 記憶體過高。')
  );
  await settle();
  expect(spoken).toEqual([]);
});

test('ADR-006：依 dashboard 的時間範圍讀取這個 panel 的歷史', async () => {
  mockedHistory.mockResolvedValue({ raw: [], templates: new Map() });
  mockedFetch.mockResolvedValue([]);
  const timeRange = { from: { valueOf: () => 1000 }, to: { valueOf: () => 2000 } };

  render(<MascotPanel {...props({ alertState: OK, timeRange })} />);

  await waitFor(() => expect(mockedHistory).toHaveBeenCalledWith('dash-1', 7, 1000, 2000));
});

test('ADR-006：讀不到歷史就退回本分頁的播報，並寫明原因（不靜默）', async () => {
  mockedHistory.mockRejectedValue(new Error('403 Forbidden'));
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '本分頁播的' }]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);

  await waitFor(() => expect(view.container.textContent).toContain('讀不到告警歷史'));
  expect(view.container.textContent).toContain('403 Forbidden');
  await waitFor(() => expect(view.container.textContent).toContain('本分頁播的'));
});

test('ADR-006：篩選框只留下符合關鍵字的紀錄（比對 label，例如 pod 名）', async () => {
  mockedHistory.mockResolvedValue({
    raw: [
      histAnn({ id: 1 }),
      histAnn({
        id: 2,
        alertName: 'DiskFull',
        text: 'DiskFull {alertname=DiskFull, pod=db-0, severity=critical} - A=99, B=99',
        data: { values: { A: 99 } },
      }),
    ],
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await waitFor(() => expect(view.container.textContent).toContain('db-0 磁碟滿了'));

  const box = view.getByPlaceholderText(/篩選紀錄/);
  fireEvent.change(box, { target: { value: 'api-7f9c' } });

  expect(view.container.textContent).toContain('api-7f9c 記憶體過高');
  expect(view.container.textContent).not.toContain('db-0 磁碟滿了');
});

test('ADR-006：範圍內紀錄超過顯示上限時提示縮小時間範圍', async () => {
  mockedHistory.mockResolvedValue({
    raw: Array.from({ length: 205 }, (_, i) => histAnn({ id: i + 1, time: i })),
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  await waitFor(() => expect(view.container.textContent).toContain('只顯示最新 200 條'));
});

/**
 * 告警在時間範圍開始前就燒起來了：載入時吉祥物照樣念（本分頁的播報），但那次狀態變化不在範圍內，
 * 紀錄裡沒有它。只顯示紀錄的話就會「念了、清單上卻找不到」。
 */
test('ADR-006：本分頁念過、但不在範圍內紀錄裡的句子，也要列在清單上', async () => {
  mockedHistory.mockResolvedValue({ raw: [], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([{ alertname: 'LongBurn', severity: 'critical', summary: '燒了三小時' }]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);

  await waitFor(() => expect(spoken.map((p) => p.text).join()).toContain('燒了三小時'));
  // 先確定已在紀錄模式（篩選框只在紀錄模式出現），否則下面的否定斷言會白過。
  await waitFor(() => expect(view.queryByPlaceholderText(/篩選紀錄/)).not.toBeNull());
  await waitFor(() => expect(view.container.textContent).toContain('偵測到告警：LongBurn'));
  expect(view.container.textContent).not.toContain('這段時間範圍內沒有播報紀錄');
});

// ─── 複審修正（reality-checker 2026-10-13） ─────────────────────────────────────

/** 可以從外部決定何時 resolve 的 promise。 */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('M3：讀取還沒回來就改了時間範圍，最後顯示的是新範圍的結果', async () => {
  mockedFetch.mockResolvedValue([]);
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  mockedHistory.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const r1 = { from: { valueOf: () => 1000 }, to: { valueOf: () => 2000 } };
  const r2 = { from: { valueOf: () => 5000 }, to: { valueOf: () => 6000 } };

  const view = render(<MascotPanel {...props({ alertState: OK, timeRange: r1 })} />);
  await waitFor(() => expect(mockedHistory).toHaveBeenCalledTimes(1));
  view.rerender(<MascotPanel {...props({ alertState: OK, timeRange: r2 })} />);
  await waitFor(() => expect(mockedHistory).toHaveBeenLastCalledWith('dash-1', 7, 5000, 6000));

  await act(async () => {
    second.resolve({ raw: [histAnn({ id: 2, text: 'MerakContainerMemoryHigh {pod=new-range, severity=warning} - A=0.93' })], templates: HIST_TEMPLATES });
  });
  await act(async () => {
    first.resolve({ raw: [histAnn({ id: 1, text: 'MerakContainerMemoryHigh {pod=old-range, severity=warning} - A=0.93' })], templates: HIST_TEMPLATES });
  });

  await waitFor(() => expect(view.container.textContent).toContain('new-range 記憶體過高'));
  expect(view.container.textContent).not.toContain('old-range');
});

test('L3：範圍內有同文字的舊紀錄，剛念的那一列也不會被吃掉', async () => {
  const sentence = '偵測到告警：LongBurn，嚴重度 critical，燒了三小時。';
  mockedHistory.mockResolvedValue({
    raw: [
      {
        id: 5,
        alertName: 'LongBurn',
        prevState: 'Normal',
        newState: 'Alerting',
        time: Date.now() - 3 * 60 * 60 * 1000,
        text: 'LongBurn {alertname=LongBurn, severity=critical} - ',
        data: { values: {} },
      },
    ],
    templates: new Map([['LongBurn', { severity: 'critical', summary: '燒了三小時' }]]),
  });
  mockedFetch.mockResolvedValue([{ alertname: 'LongBurn', severity: 'critical', summary: '燒了三小時' }]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(view.queryByPlaceholderText(/篩選紀錄/)).not.toBeNull());
  await waitFor(() => expect(spoken.map((p) => p.text)).toContain(sentence));

  await waitFor(() => {
    const rows = Array.from(view.container.querySelectorAll('[data-origin]'));
    expect(rows.filter((r) => r.textContent?.includes(sentence)).map((r) => r.getAttribute('data-origin')).sort()).toEqual([
      'history',
      'session',
    ]);
  });
});

test('H1：每一列標明來源（data-origin＝history／session），探測才分得出紀錄列', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  await waitFor(() => expect(view.container.querySelectorAll('[data-origin="history"]').length).toBe(1));
});

test('L2：原始狀態變化拿滿上限時，提示寫的是「超過 500 筆」而不是「只顯示 200 條」', async () => {
  const raw = Array.from({ length: 500 }, (_, i) => histAnn({ id: i + 1, newState: 'Pending' }));
  raw[0] = histAnn({ id: 9999 });
  mockedHistory.mockResolvedValue({ raw, templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  await waitFor(() => expect(view.container.textContent).toContain('超過 500 筆'));
  expect(view.container.textContent).not.toContain('只顯示最新 200 條');
});

test('紀錄模式下新的在上（依狀態變化的時間）', async () => {
  mockedHistory.mockResolvedValue({
    raw: [
      histAnn({ id: 1, time: 1000, text: 'MerakContainerMemoryHigh {pod=older, severity=warning} - A=0.93' }),
      histAnn({ id: 2, time: 2000, text: 'MerakContainerMemoryHigh {pod=newer, severity=warning} - A=0.93' }),
    ],
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await waitFor(() => expect(view.container.textContent).toContain('older'));

  const t = view.container.textContent ?? '';
  expect(t.indexOf('newer')).toBeLessThan(t.indexOf('older'));
});

// ─── 語音開關（每個瀏覽器各自的靜音，存在本機） ───────────────────────────────────

const MUTE_KEY = 'augur-mascot-panel.muted';

test('語音開關：預設「語音開」；按下變「靜音中」，靜音時告警照樣進清單但不念', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '很吵的告警' }]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  // 等第一次（OK）的評估跑完：還在跑時導播 effect 會跳過下一輪（既有的 busy 守門）。
  await settle();

  const toggle = view.getByTestId('voice-toggle');
  expect(toggle.textContent).toContain('語音開');
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(toggle);
  expect(view.getByTestId('voice-toggle').textContent).toContain('靜音中');
  expect(view.getByTestId('voice-toggle').getAttribute('aria-pressed')).toBe('true');

  view.rerender(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(view.container.textContent).toContain('很吵的告警'));
  await settle();
  expect(spoken).toEqual([]);
});

test('語音開關：靜音記在本機，重新整理（重新掛載）後還是靜音', async () => {
  window.localStorage.setItem(MUTE_KEY, '1');
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  expect(view.getByTestId('voice-toggle').textContent).toContain('靜音中');
  await settle();
});

test('語音開關：切回「語音開」時叫醒語音引擎，之後的告警照念', async () => {
  window.localStorage.setItem(MUTE_KEY, '1');
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '要念的告警' }]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();

  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(view.getByTestId('voice-toggle').textContent).toContain('語音開');
  expect(speakerCalls.unlock).toBeGreaterThanOrEqual(1);
  expect(window.localStorage.getItem(MUTE_KEY)).toBe('0');

  view.rerender(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.map((p) => p.text).join()).toContain('要念的告警'));
});

test('語音開關：切到靜音時，正在念的那句立刻停掉，嘴型驅動也停（F1）', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '念到一半' }]);
  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  act(() => capturedEvents?.onStart?.(spoken[0]!));
  const stopBefore = speakerCalls.stop;
  const flapBefore = flapCalls.stop;

  fireEvent.click(view.getByTestId('voice-toggle'));

  expect(view.getByTestId('voice-toggle').textContent).toContain('靜音中');
  expect(speakerCalls.stop).toBeGreaterThan(stopBefore);
  expect(flapCalls.stop).toBeGreaterThan(flapBefore);
});

test('語音開關：本機儲存讀寫丟例外時照樣能用（預設語音開，切換仍生效）', async () => {
  const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  try {
    mockedFetch.mockResolvedValue([]);
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    expect(view.getByTestId('voice-toggle').textContent).toContain('語音開');
    fireEvent.click(view.getByTestId('voice-toggle'));
    expect(view.getByTestId('voice-toggle').textContent).toContain('靜音中');
    await settle();
  } finally {
    get.mockRestore();
    set.mockRestore();
  }
});

test('語音開關：panel 設定把語音關掉時不顯示開關', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK, options: { enableTTS: false } })} />);
  expect(view.queryByTestId('voice-toggle')).toBeNull();
  await settle();
});

/**
 * EKS 實測（2026-10-14）：頁面打開時告警已在燒，吉祥物馬上念，但使用者還沒在頁面上點過 ——
 * 瀏覽器回 `not-allowed`，那一句就此作廢（dedup 已記為念過），之後按什麼都救不回來。
 * 這時按鈕若只是「開／靜音」二態，使用者按下去反而變成靜音。
 */
test('瀏覽器擋下發聲（not-allowed）：按鈕寫「點一下啟用語音」，按下重念被擋的句子，且不會變成靜音', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '被擋掉的告警' }]);
  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.map((p) => p.text).join()).toContain('被擋掉的告警'));
  const blockedPlan = spoken[spoken.length - 1]!;

  act(() => capturedEvents?.onError?.('not-allowed', blockedPlan));
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');

  const before = spoken.length;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(spoken.length).toBe(before + 1);
  expect(spoken[spoken.length - 1]!.text).toBe(blockedPlan.text);
  expect(speakerCalls.unlock).toBeGreaterThanOrEqual(1);
  expect(view.getByTestId('voice-toggle').getAttribute('aria-pressed')).toBe('false');
  expect(window.localStorage.getItem(MUTE_KEY)).not.toBe('1');
});

test('被擋下的「試聽」不重念 —— 那只是測試聲音，不是告警', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  fireEvent.click(view.getByTestId('tts-preview'));
  const previewPlan = spoken[spoken.length - 1]!;
  act(() => capturedEvents?.onError?.('not-allowed', previewPlan));
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');

  const before = spoken.length;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(spoken.length).toBe(before);
  expect(view.getByTestId('voice-toggle').getAttribute('aria-pressed')).toBe('false');
});

// ─── 語音開關：複審修正（F2／F3／F4／F7） ─────────────────────────────────────

/** 製造一則被擋下的 plan（直接觸發 onError，不經過真的語音引擎）。 */
function blockedPlan(name: string, status: 'firing' | 'resolved', text: string): BroadcastPlan {
  return { text, severity: 'critical', emotion: status === 'firing' ? 'critical' : 'resolved', name, status };
}

test('F2：補念去重 —— 同一則告警只念最後的狀態；被擋時已恢復的，只念恢復句', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  act(() => {
    capturedEvents?.onError?.('not-allowed', blockedPlan('A', 'firing', '偵測到告警：A。'));
    capturedEvents?.onError?.('not-allowed', blockedPlan('B', 'firing', '偵測到告警：B。'));
    capturedEvents?.onError?.('not-allowed', blockedPlan('B', 'firing', '偵測到告警：B。'));
    capturedEvents?.onError?.('not-allowed', blockedPlan('A', 'resolved', '告警已恢復：A。'));
  });
  const before = spoken.length;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(spoken.slice(before).map((p) => p.text)).toEqual(['偵測到告警：B。', '告警已恢復：A。']);
});

test('F2：超過 10 分鐘的被擋句不補念（牆面螢幕沒人點、累積好幾小時的情形）', async () => {
  const realNow = Date.now;
  let now = 1_000_000_000_000;
  Date.now = () => now;
  try {
    mockedFetch.mockResolvedValue([]);
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await settle();
    act(() => capturedEvents?.onError?.('not-allowed', blockedPlan('Old', 'firing', '偵測到告警：Old。')));
    now += 11 * 60 * 1000;
    act(() => capturedEvents?.onError?.('not-allowed', blockedPlan('New', 'firing', '偵測到告警：New。')));
    const before = spoken.length;
    fireEvent.click(view.getByTestId('voice-toggle'));
    expect(spoken.slice(before).map((p) => p.text)).toEqual(['偵測到告警：New。']);
  } finally {
    Date.now = realNow;
  }
});

test('F7：名字剛好叫 preview 的真告警被擋，照樣補念（試聽是以物件身分辨識，不是名字）', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  act(() => capturedEvents?.onError?.('not-allowed', blockedPlan('preview', 'firing', '偵測到告警：preview。')));
  const before = spoken.length;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(spoken.slice(before).map((p) => p.text)).toEqual(['偵測到告警：preview。']);
});

test('F3：外部語音被自動播放政策擋下（聲線標籤含 autoplay-blocked）也算「被擋」，按下是叫醒而不是靜音', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  act(() => capturedEvents?.onVoice?.('引擎預設（外部語音失敗：autoplay-blocked，已降級）'));
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');
  const unlockBefore = speakerCalls.unlock;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(speakerCalls.unlock).toBeGreaterThan(unlockBefore);
  expect(view.getByTestId('voice-toggle').getAttribute('aria-pressed')).toBe('false');
  expect(window.localStorage.getItem(MUTE_KEY)).not.toBe('1');
});

test('F4：同一頁兩個吉祥物 panel —— 一個按靜音，另一個立刻同步', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(
    <>
      <MascotPanel {...props({ alertState: OK })} />
      <MascotPanel {...props({ alertState: OK })} />
    </>
  );
  await settle();
  const [a, b] = view.getAllByTestId('voice-toggle');
  fireEvent.click(a!);
  expect(a!.textContent).toContain('靜音中');
  expect(b!.textContent).toContain('靜音中');
  fireEvent.click(b!);
  expect(a!.textContent).toContain('語音開');
});

/**
 * N1（第二輪複審）：外部語音被擋時「被擋」是從聲線標籤推得，而標籤要等下一次外部語音成功才會改回。
 * 按下後若仍顯示「點一下啟用語音」，使用者就按不到靜音 —— 正是當初「按了不會變」的症狀。
 */
test('N1：外部語音被擋，按一下後變回「語音開」，再按一下能靜音；之後再被擋會再提示', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await settle();
  const blockedLabel = '引擎預設（外部語音失敗：autoplay-blocked，已降級）';
  act(() => capturedEvents?.onVoice?.(blockedLabel));
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');

  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(view.getByTestId('voice-toggle').textContent).toContain('語音開');
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(view.getByTestId('voice-toggle').textContent).toContain('靜音中');
  fireEvent.click(view.getByTestId('voice-toggle'));

  // 外部語音恢復一次之後又被擋：要再提示（不能被先前的「已確認」吃掉）
  act(() => capturedEvents?.onVoice?.('外部語音（tts.local:8765）'));
  act(() => capturedEvents?.onVoice?.(blockedLabel));
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');
});

// ---------------------------------------------------------------------------
// ROADMAP 附錄-7：跨 panel 偵測降級後可恢復
//
// 這一組是全檔唯一把 panel render 在**真的 `[data-viz-panel-key]` 容器裡**的測試。
// 其餘測試都 render 在 RTL 預設的裸 div 上，所以 `probeDashboardDom` 永遠降級 ——
// 那正是它們要的（降級路徑），但也表示升回這條路在這組之前一行都沒被跑過。
// ---------------------------------------------------------------------------

/** 造一個 Grafana 的 panel 容器（屬性名與實測值一致，見 dashboardPanels.ts 檔頭）。 */
function panelContainer(key: string, pluginId?: string): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-viz-panel-key', key);
  if (pluginId) {
    el.setAttribute('data-plugin-id', pluginId);
  }
  document.body.appendChild(el);
  return el;
}

const STAGE_RECT = {
  left: 0,
  top: 0,
  width: 252,
  height: 252,
  right: 252,
  bottom: 252,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect;

test('附錄-7：mount 時只看到自己 → 降級；之後出現別的 panel → 升回，別的 panel 座標上的 pointermove 也改視線', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const spriteGaze = jest.spyOn(SpriteController.prototype, 'setGaze');
  const mine = panelContainer('panel-7', 'augur-mascot-panel');
  let other: HTMLElement | null = null;
  try {
    const view = render(<MascotPanel {...props({})} />, { container: mine });
    await settle();
    // dashboard 上只有自己 → 看得到的 panel < 2 → 降級。
    expect(view.getByText('限本 panel')).toBeInTheDocument();

    const stage = view.getByTestId('mascot-stage');
    jest.spyOn(stage, 'getBoundingClientRect').mockReturnValue(STAGE_RECT);

    // 降級期間：listener 只在自己的容器上，派發在 document 上的 pointermove 收不到
    // → 視線不動。（這條同時是「升回後那條斷言」的對照組：兩條差別只有升回。）
    spriteGaze.mockClear();
    await act(async () => {
      document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 900, clientY: 900 }));
      jest.advanceTimersByTime(32); // 跑掉 rAF（fake timers 下 rAF 也是假的）
    });
    expect(spriteGaze).not.toHaveBeenCalled();

    // dashboard 上長出第二個 panel（延後 render、或使用者展開收起來的 row）。
    other = panelContainer('panel-9', 'timeseries');
    await act(async () => {
      jest.advanceTimersByTime(DOM_PROBE_RETRY_INTERVAL_MS);
    });
    expect(view.getByText('全頁追蹤')).toBeInTheDocument();

    // AC-2 的核心：chip 說全頁追蹤，事件就真的要來自 document。
    // 座標 (900, 900) 落在別的 panel 上、完全不在自己的容器內。
    spriteGaze.mockClear();
    await act(async () => {
      document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 900, clientY: 900 }));
      jest.advanceTimersByTime(32);
    });
    expect(spriteGaze).toHaveBeenLastCalledWith(8);

    // 點擊也要用升回後那份能力（onClick 讀 domRef 而不是 mount 當下的閉包）。
    // jsdom 沒有 elementFromPoint，自己裝一個（dashboardPanels.test.ts 有同樣的註解）。
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      writable: true,
      value: () => other,
    });
    await act(async () => {
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 900, clientY: 900 }));
    });
    expect(view.getByText(/最後點擊：panel-9 · timeseries/)).toBeInTheDocument();
  } finally {
    delete (document as unknown as Record<string, unknown>).elementFromPoint;
    other?.remove();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('附錄-7：升回後卸載 —— listener 是從 document（實際綁著的那個）拿掉，host 上的在升回時就拿掉了', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const mine = panelContainer('panel-7');
  let other: HTMLElement | null = null;
  try {
    const view = render(<MascotPanel {...props({})} />, { container: mine });
    await settle();
    const stage = view.getByTestId('mascot-stage');
    const hostRemove = jest.spyOn(stage, 'removeEventListener');
    const docAdd = jest.spyOn(document, 'addEventListener');
    const docRemove = jest.spyOn(document, 'removeEventListener');

    other = panelContainer('panel-9');
    await act(async () => {
      jest.advanceTimersByTime(DOM_PROBE_RETRY_INTERVAL_MS);
    });
    // 升回 = 舊 target 解綁 + 新 target 綁上。少了前半段，host 上會留一份殭屍 listener。
    expect(hostRemove.mock.calls.map((c) => c[0])).toEqual(['pointermove', 'click']);
    expect(docAdd.mock.calls.map((c) => c[0]).filter((t) => t === 'pointermove' || t === 'click')).toEqual([
      'pointermove',
      'click',
    ]);

    docRemove.mockClear();
    view.unmount();
    expect(docRemove.mock.calls.map((c) => c[0]).filter((t) => t === 'pointermove' || t === 'click')).toEqual([
      'pointermove',
      'click',
    ]);
  } finally {
    other?.remove();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('附錄-7：降級中卸載 —— 重試的計時器也清掉，之後不再碰 DOM', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const mine = panelContainer('panel-7');
  let other: HTMLElement | null = null;
  try {
    const view = render(<MascotPanel {...props({})} />, { container: mine });
    await settle();
    expect(view.getByText('限本 panel')).toBeInTheDocument();

    view.unmount();
    // 卸載後才出現第二個 panel：計時器若沒清掉，它會探到 DOM 並對已卸載的元件 setState。
    other = panelContainer('panel-9');
    const probes = jest.spyOn(document, 'querySelectorAll');
    await act(async () => {
      jest.advanceTimersByTime((DOM_PROBE_RETRY_LIMIT + 2) * DOM_PROBE_RETRY_INTERVAL_MS);
    });
    expect(probes).not.toHaveBeenCalled();
  } finally {
    other?.remove();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

test('附錄-7：計時器的重試窗用完之後，面板自己的 pointermove 仍會帶著升回（節流窗內的那次不帶）', async () => {
  mockedFetch.mockResolvedValue([]);
  jest.useFakeTimers();
  const spriteGaze = jest.spyOn(SpriteController.prototype, 'setGaze');
  const mine = panelContainer('panel-7', 'augur-mascot-panel');
  let other: HTMLElement | null = null;
  try {
    const view = render(<MascotPanel {...props({})} />, { container: mine });
    await settle();
    const stage = view.getByTestId('mascot-stage');
    jest.spyOn(stage, 'getBoundingClientRect').mockReturnValue(STAGE_RECT);

    // 把有界的計時器重試整個燒完 —— 之後 watcher 不會再自己探了，
    // 「動一下游標就升回」是唯一剩下的途徑（也是這條票要修的症狀本體）。
    await act(async () => {
      jest.advanceTimersByTime(DOM_PROBE_RETRY_LIMIT * DOM_PROBE_RETRY_INTERVAL_MS);
    });
    expect(view.getByText('限本 panel')).toBeInTheDocument();

    other = panelContainer('panel-9', 'timeseries');

    // 緊接最後一次重試之後動游標：還在節流窗內 → 不探，所以仍然降級。
    // （若面板端把 recheck 接錯成「每個 raf 都探」，這條會先紅。）
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 10, clientY: 10 }));
      jest.advanceTimersByTime(32);
    });
    expect(view.getByText('限本 panel')).toBeInTheDocument();

    // 節流窗過了之後再動一次游標：這一下才真的重探並升回。
    await act(async () => {
      jest.advanceTimersByTime(DOM_PROBE_RECHECK_MIN_INTERVAL_MS);
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 10, clientY: 10 }));
      jest.advanceTimersByTime(32);
    });
    expect(view.getByText('全頁追蹤')).toBeInTheDocument();

    // 而且 target 真的跟著換了（AC-2）：事件來源改成 document，別的 panel 座標也算。
    spriteGaze.mockClear();
    await act(async () => {
      document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 900, clientY: 900 }));
      jest.advanceTimersByTime(32);
    });
    expect(spriteGaze).toHaveBeenLastCalledWith(8);
  } finally {
    other?.remove();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

// ---------------------------------------------------------------------------
// #51：嚴重度別名的接線。這支檔案是導播管線唯一的匯流處 ——
// 別名若只進了 core/ 而沒接上 effect，core 的測試照樣全綠而面板行為毫無變化。
// ---------------------------------------------------------------------------

test('#51：選項留空時 P1 這類 label 照舊被門檻擋掉（AC-1 的接線面）', async () => {
  // ⚠️ 要有一則**過得了門檻**的對照句（LOW-2）。只 `await settle()` 就斷言 spoken 為空的話，
  // evaluate 鏈可能根本還沒跑完 —— 那條測試不論實作怎樣都會綠。先等 critical 被念出，
  // 才證明這一輪評估真的跑完了，此時 P1 沒被念才是「被門檻擋掉」。
  mockedFetch.mockResolvedValue([
    { alertname: 'Pager', severity: 'P1', summary: '值班被叫起來' },
    { alertname: 'Ctrl', severity: 'critical', summary: '對照組' },
  ]);
  render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.map((p) => p.text).join(' ')).toContain('對照組'));
  // OPTIONS.minSeverity = 'warning'；P1 查不到 → 排名 0 → 不放行。
  expect(spoken.map((p) => p.text).join(' ')).not.toContain('值班被叫起來');
  expect(spoken).toHaveLength(1);
});

test('#51：設了 severityAliases，P1 過得了門檻、表情吃別名，句子保留原始 label', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'Pager', severity: 'P1', summary: '值班被叫起來' }]);
  render(
    <MascotPanel {...props({ alertState: ALERTING, options: { severityAliases: ' p1 = CRITICAL , 亂寫 ' } })} />
  );
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(spoken).toHaveLength(1);
  // 門檻與表情都以 critical 判斷；格式錯誤的那一項被略過而不影響合法的那一項。
  expect(spoken[0]!.emotion).toBe('critical');
  expect(spoken[0]!.severity).toBe('p1');
  expect(spoken[0]!.text).toContain('嚴重度 p1');
});

test('#51：別名也接到播報紀錄上 —— 設了別名的 P1 紀錄會列在清單裡（LOW-1）', async () => {
  // 這一條守的是「播過、紀錄裡卻沒有」：紀錄的門檻與播報同一個 meetsMin，
  // 若 MascotPanel 只把別名傳給導播 effect 而漏了 history effect，這則 P1 紀錄
  // 會被 minSeverity=warning 擋掉而從清單消失，而上面兩條測試照樣全綠。
  mockedHistory.mockResolvedValue({
    raw: [histAnn({ text: histAnn().text.replace('severity=warning', 'severity=P1') })],
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);

  const view = render(
    <MascotPanel {...props({ alertState: OK, options: { severityAliases: 'P1=critical' } })} />
  );

  await waitFor(() =>
    expect(view.container.textContent).toContain('偵測到告警：MerakContainerMemoryHigh，嚴重度 p1，目前數值 0.93，api-7f9c 記憶體過高。')
  );
  // 紀錄一句都不念（ADR-006 決策 5）—— 別名不改這條分界。
  await settle();
  expect(spoken).toEqual([]);
});

test('#51：留空時那則 P1 紀錄照舊被門檻擋掉（上一條的對照組）', async () => {
  mockedHistory.mockResolvedValue({
    raw: [
      histAnn({ text: histAnn().text.replace('severity=warning', 'severity=P1') }),
      histAnn({
        id: 12,
        alertName: 'DiskFull',
        text: 'DiskFull {alertname=DiskFull, pod=db-0, severity=critical} - A=99, B=99',
        data: { values: { A: 99 } },
      }),
    ],
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  // 先等那則 critical 的紀錄到位，才證明這一次讀取真的跑完了。
  await waitFor(() => expect(view.container.textContent).toContain('db-0 磁碟滿了'));
  expect(view.container.textContent).not.toContain('api-7f9c 記憶體過高');
});

// ---------------------------------------------------------------------------
// #63：值班靜音時段的接線。時段的判斷在導播裡（`BroadcastDirector.test.ts` 以注入的
// 時鐘涵蓋時段內／外／跨午夜／quietAllowCritical）；這一段看的是**選項有沒有真的到導播**。
// 兩個選項若只進了 panelOptions 而沒帶進 evaluate 的設定，上面那些測試照樣全綠而面板行為毫無變化。
// ---------------------------------------------------------------------------

/**
 * 以**現在的本地時間**為基準組一個 `HH:MM-HH:MM`（offset 以分鐘計）。
 * 不寫死時刻、也不動系統時間 —— 元件這一側用的是真的 `Date.now()`（導播的預設時鐘），
 * 而 ±60 分鐘的偏移讓這幾條測試在一天裡的任何一刻跑都成立（含跨午夜）。
 */
function rangeAround(startOffsetMin: number, endOffsetMin: number): string {
  const stamp = (offsetMin: number) => {
    const t = new Date(Date.now() + offsetMin * 60_000);
    return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  };
  return `${stamp(startOffsetMin)}-${stamp(endOffsetMin)}`;
}

test('#63：現在落在 quietHours 內 —— 告警照樣進清單，但一句都不念', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '半夜的告警' }]);
  const view = render(
    <MascotPanel {...props({ alertState: ALERTING, options: { quietHours: rangeAround(-60, 60) } })} />
  );
  // 先等它出現在清單上 —— 這一輪評估真的跑完了（與語音開關那條測試同一招）。
  await waitFor(() => expect(view.container.textContent).toContain('半夜的告警'));
  await settle();
  expect(spoken).toEqual([]);
});

test('#63：現在不在 quietHours 內 —— 照常念（上一條的對照組）', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '白天的告警' }]);
  render(<MascotPanel {...props({ alertState: ALERTING, options: { quietHours: rangeAround(60, 120) } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(spoken).toHaveLength(1);
  expect(spoken[0]!.text).toContain('白天的告警');
});

test('#63 AC-3：quietAllowCritical 開著時，時段內只有 critical 念得出來', async () => {
  mockedFetch.mockResolvedValue([
    { alertname: 'Disk', severity: 'warning', summary: '磁碟快滿' },
    { alertname: 'CPU', severity: 'critical', summary: '要人起來處理' },
  ]);
  const view = render(
    <MascotPanel
      {...props({
        alertState: ALERTING,
        options: { quietHours: rangeAround(-60, 60), quietAllowCritical: true },
      })}
    />
  );
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  await settle();
  // 清單兩則都有（畫面照常更新），念出來的只有 critical 那則。
  expect(view.container.textContent).toContain('磁碟快滿');
  expect(view.container.textContent).toContain('要人起來處理');
  expect(spoken).toHaveLength(1);
  expect(spoken[0]!.emotion).toBe('critical');
});

test('#63 AC-1：quietHours 留空時照常念出', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '照念' }]);
  render(<MascotPanel {...props({ alertState: ALERTING, options: { quietHours: '' } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(spoken).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// #71：speakValue 的接線。這支檔案是導播與播報紀錄兩條路唯一的匯流處 ——
// 選項若只進了 core/ 而沒接上這兩個 effect，core 的測試照樣全綠而面板毫無變化。
// ---------------------------------------------------------------------------

test('#71 AC-1：既有的選項 fixture（沒有 speakValue 這個鍵）照舊念出數值', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '照念', value: 1 }]);
  render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(spoken[0]!.text).toBe('偵測到告警：CPU，嚴重度 critical，目前數值 1，照念。');
});

test('#71 AC-2：speakValue 關掉後念出的句子不含數值子句（導播那一側的接線）', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '照念', value: 1 }]);
  render(<MascotPanel {...props({ alertState: ALERTING, options: { speakValue: false } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  expect(spoken[0]!.text).toBe('偵測到告警：CPU，嚴重度 critical，照念。');
  // 欄位照舊帶原值 —— 關掉的是念出來的那一段，不是資料。
  expect(spoken[0]!.value).toBe(1);
});

test('#71 AC-3：speakValue 關掉後播報紀錄的句子也不含數值子句（history 那一側的接線）', async () => {
  // 這一條守的是「念的沒有數值、紀錄裡卻有」：若只把選項傳給導播 effect 而漏了
  // history effect，上面那條測試照樣全綠（ADR-006 要的是兩邊逐字相同）。
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK, options: { speakValue: false } })} />);

  await waitFor(() =>
    expect(view.container.textContent).toContain('偵測到告警：MerakContainerMemoryHigh，嚴重度 warning，api-7f9c 記憶體過高。')
  );
  expect(view.container.textContent).not.toContain('目前數值');
  // 紀錄一句都不念（ADR-006 決策 5）—— 這個選項不改那條分界。
  await settle();
  expect(spoken).toEqual([]);
});

// ─── #69：告警名稱取自哪個 label ─────────────────────────────────────────────
//
// 取名本身在 `sources/panelAlerts.ts`（`alertNameOf`，由 `panelAlerts.test.ts` 釘住），
// 而 `fetchPanelRules` 在本檔是 mock —— 所以這裡看的是**接線**與**接線之後的下游**：
// 選項有沒有一路傳到 rules fetcher，以及兩個名字不同的告警在補念那一段會不會被當成同一則。

test('#69：alertNameLabel 原樣（修掉前後空白）傳給 rules fetcher', async () => {
  mockedFetch.mockResolvedValue([]);
  render(<MascotPanel {...props({ alertState: ALERTING, options: { alertNameLabel: '  wall_alertname  ' } })} />);
  await waitFor(() => expect(mockedFetch).toHaveBeenCalled());
  // 第三個參數就是這個選項 —— 少傳它不會讓 typecheck 紅（參數是選填的），
  // 症狀是使用者設了選項卻完全沒反應。
  expect(mockedFetch).toHaveBeenCalledWith('dash-1', 7, 'wall_alertname');
  await settle();
});

test('#69 AC-1：沒設這個選項時連第三個參數都不傳 —— 呼叫形狀與這個選項不存在時逐字相同', async () => {
  mockedFetch.mockResolvedValue([]);
  render(<MascotPanel {...props({ alertState: ALERTING })} />);
  await waitFor(() => expect(mockedFetch).toHaveBeenCalled());
  // `toHaveBeenCalledWith` 連參數個數都算，所以這條就是「留空 = 完全相同」的機械保證
  // （既有的 dashboard uid 後備測試也是這麼寫的，一行沒改）。
  expect(mockedFetch).toHaveBeenCalledWith('dash-1', 7);
  await settle();
});

test('#69 AC-5：一條總規則底下的兩則被擋下後按一下，兩則都補念（補念去重是按名字）', async () => {
  // AC-2 之後這兩則的 `name` 不同（取自各自的 `wall_alertname`），所以 ADR-007 決策 3
  // 那條「同一個 BroadcastPlan.name 只補最後狀態」不會把它們併成一則。
  // 假 fetcher 跑**真的** `parseRulesResponse`，並吃元件傳進來的第三個參數（label）：
  // 選項沒接到 fetcher 的話，兩則都會叫 OncallWall、被併成一則，這支測試會紅。
  const wallRaw = {
    data: {
      groups: [
        {
          rules: [
            {
              name: 'OncallWall',
              state: 'firing',
              labels: { severity: 'critical' },
              annotations: { __dashboardUid__: 'dash-1', __panelId__: '7', summary: '總規則的摘要' },
              alerts: [
                {
                  state: 'Alerting',
                  labels: { alertname: 'OncallWall', wall_alertname: 'Watchdog', severity: 'critical' },
                  annotations: { summary: '看門狗還活著' },
                },
                {
                  state: 'Alerting',
                  labels: { alertname: 'OncallWall', wall_alertname: 'KubeletTooManyPods', severity: 'critical' },
                  annotations: { summary: 'pod 數量過多' },
                },
              ],
            },
          ],
        },
      ],
    },
  };
  mockedFetch.mockImplementation((uid: string, panelId: number, label?: string) =>
    Promise.resolve(parseRulesResponse(wallRaw, uid, panelId, label))
  );
  const view = render(<MascotPanel {...props({ alertState: ALERTING, options: { alertNameLabel: 'wall_alertname' } })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThanOrEqual(2));
  const blocked = spoken.slice(0, 2);
  expect(blocked.map((p) => p.name)).toEqual(['Watchdog', 'KubeletTooManyPods']);

  // 瀏覽器兩則都擋下
  act(() => {
    for (const plan of blocked) {
      capturedEvents?.onError?.('not-allowed', plan);
    }
  });
  expect(view.getByTestId('voice-toggle').textContent).toContain('點一下啟用語音');

  const before = spoken.length;
  fireEvent.click(view.getByTestId('voice-toggle'));
  expect(spoken.slice(before).map((p) => p.name)).toEqual(['Watchdog', 'KubeletTooManyPods']);
  expect(spoken.slice(before).map((p) => p.text)).toEqual(blocked.map((p) => p.text));
  await settle();
});

// ─── #70：播報紀錄的名字也跟著 alertNameLabel ───────────────────────────────────
//
// 取名本身在 `sources/history.ts`（`historyAlertNameOf`，由 `history.test.ts` 釘住）。
// 這裡看的是**接線**與接線之後的下游：選項有沒有進到紀錄計算，以及兩邊同名之後
// sessionOnly 的合併會不會把同一則列兩次（AC-5）。

/** AC-5 的兩端：rules 端點（播報）與狀態歷史（紀錄）講同一則告警，句子要逐字相同。 */
const WALL_SENTENCE = '偵測到告警：KubeletTooManyPods，嚴重度 critical，pod 數量過多。';

function wallHistory(over: Record<string, unknown> = {}) {
  return {
    raw: [
      {
        id: 21,
        alertName: 'AugurWall',
        prevState: 'Normal',
        newState: 'Alerting',
        // 落在 SESSION_MATCH_WINDOW_MS（10 分）內，所以合併的時間條件成立。
        time: Date.now(),
        text: 'AugurWall {alertname=AugurWall, wall_alertname=KubeletTooManyPods, severity=critical} - ',
        data: { values: {} },
        ...over,
      },
    ],
    // 鍵是**規則名**（AC-4）：摘要是純文字，所以紀錄句與 rules 端點給的渲染結果逐字相同。
    templates: new Map([['AugurWall', { severity: 'critical', summary: 'pod 數量過多' }]]),
  };
}

test('#70 AC-5：兩邊都用 label 值當名字 —— 同一則告警在清單上只出現一次', async () => {
  mockedHistory.mockResolvedValue(wallHistory());
  mockedFetch.mockResolvedValue([{ alertname: 'KubeletTooManyPods', severity: 'critical', summary: 'pod 數量過多' }]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING, options: { alertNameLabel: 'wall_alertname' } })} />);

  // 先確定兩端都真的到了：念過（播報端）＋已在紀錄模式（紀錄端讀成功）。
  await waitFor(() => expect(spoken.map((p) => p.text)).toContain(WALL_SENTENCE));
  await waitFor(() => expect(view.queryByPlaceholderText(/篩選紀錄/)).not.toBeNull());
  await waitFor(() => expect(view.container.querySelectorAll('[data-origin="history"]').length).toBe(1));

  const rows = Array.from(view.container.querySelectorAll('[data-origin]'));
  const hit = rows.filter((r) => r.textContent?.includes(WALL_SENTENCE));
  // 紀錄端若還用規則名，這一則的紀錄句會是「…：AugurWall…」而對不上本分頁念過的句子，
  // sessionOnly 就會把同一則再補一列（L3 的那條測試證明對不上時真的會多一列）。
  expect(hit.map((r) => r.getAttribute('data-origin'))).toEqual(['history']);
  // eks-infra#1210 的症狀：清單上不該出現總規則的名字。
  expect(view.container.textContent).not.toContain('AugurWall');
  await settle();
});

test('#70 AC-5 對照組：這一筆沒有那個 label 時退回規則名，於是兩邊不同名、各列一列', async () => {
  // AC-3 的退路（label 不存在）確實會讓兩邊不同名 —— 那不是本票要修的事，
  // 而是這個合併條件本來的語意（同文字才算同一則）。列出來才看得見，不會靜默吃掉一則。
  mockedHistory.mockResolvedValue(wallHistory({ text: 'AugurWall {alertname=AugurWall, severity=critical} - ' }));
  mockedFetch.mockResolvedValue([{ alertname: 'KubeletTooManyPods', severity: 'critical', summary: 'pod 數量過多' }]);

  const view = render(<MascotPanel {...props({ alertState: ALERTING, options: { alertNameLabel: 'wall_alertname' } })} />);

  await waitFor(() => expect(spoken.map((p) => p.text)).toContain(WALL_SENTENCE));
  await waitFor(() => expect(view.container.querySelectorAll('[data-origin="history"]').length).toBe(1));
  await waitFor(() => expect(view.container.querySelectorAll('[data-origin="session"]').length).toBe(1));
  expect(view.container.textContent).toContain('偵測到告警：AugurWall，');
  await settle();
});

test('#70 AC-1：沒設這個選項時紀錄的名字照舊是規則名', async () => {
  mockedHistory.mockResolvedValue(wallHistory());
  mockedFetch.mockResolvedValue([]);

  const view = render(<MascotPanel {...props({ alertState: OK })} />);

  await waitFor(() => expect(view.container.textContent).toContain('偵測到告警：AugurWall，'));
  expect(view.container.textContent).not.toContain('KubeletTooManyPods');
  await settle();
});

// ---------------------------------------------------------------------------
// #64：抖動抑制的接線。判斷在導播裡（`BroadcastDirector.test.ts` 與 `flapping.test.ts`
// 以注入的時鐘涵蓋門檻、解除與各種互動）；這一段看的是**兩個選項有沒有真的到導播**。
// 選項只進了 panelOptions 而沒帶進 evaluate 的設定時，那邊照樣全綠而面板行為毫無變化。
// ---------------------------------------------------------------------------

/** 翻一次：ALERTING → OK（firing → resolved）或反向。每次都換一個新的 data 物件。 */
async function flipPanel(
  view: ReturnType<typeof render>,
  states: unknown[],
  options: Partial<MascotPanelOptions>
): Promise<void> {
  for (const alertState of states) {
    view.rerender(<MascotPanel {...props({ alertState, options })} />);
    await settle();
  }
}

test('#64：門檻與窗長真的帶進導播 —— 門檻 1 時第三次狀態變化不念，清單照常更新', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '一直在翻' }]);
  // 門檻 1 = 第 1 次翻轉就達標（達標那一次照念），所以第 2 次翻轉起不念。
  const options = { flappingThreshold: 1, flappingWindowMin: 60 };
  const view = render(<MascotPanel {...props({ alertState: ALERTING, options })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  await flipPanel(view, [OK, { ...ALERTING }], options);

  // firing（第 1 輪）與 resolved（第 1 次翻轉、達標那一次）念得出來，第 2 次翻轉不念。
  expect(spoken.map((p) => p.status)).toEqual(['firing', 'resolved']);
  // 清單照常更新：被抑制的那一則也進了 feed —— 三輪各一列（只念了兩句）。
  // 用列數而不是 toContain：feed 會累積，第 1 輪之後 toContain 就恆真了。
  expect((view.container.textContent ?? '').match(/一直在翻/g)).toHaveLength(3);
});

test('#64 AC-1：門檻 0（預設）時同一段翻轉一句都不少 —— 上一條的對照組', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '一直在翻' }]);
  const options = { flappingThreshold: 0, flappingWindowMin: 60 };
  const view = render(<MascotPanel {...props({ alertState: ALERTING, options })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  await flipPanel(view, [OK, { ...ALERTING }], options);
  expect(spoken.map((p) => p.status)).toEqual(['firing', 'resolved', 'firing']);
});

test('#64：窗長為 0（設定無效）時視同關閉 —— 門檻填了也照念', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '一直在翻' }]);
  const options = { flappingThreshold: 1, flappingWindowMin: 0 };
  const view = render(<MascotPanel {...props({ alertState: ALERTING, options })} />);
  await waitFor(() => expect(spoken.length).toBeGreaterThan(0));
  await flipPanel(view, [OK, { ...ALERTING }], options);
  expect(spoken.map((p) => p.status)).toEqual(['firing', 'resolved', 'firing']);
});

// ─── #80：播報紀錄匯出 CSV ──────────────────────────────────────────────────────

/**
 * 攔下下載動作，讓測試看得到「下載了什麼」。
 *
 * jsdom 沒有 `URL.createObjectURL`／`revokeObjectURL`，`Blob` 也沒有 `text()`，
 * 所以這裡換掉三樣東西：記下建構參數的 `Blob` 子類別、兩個 object URL 函式，
 * 以及 `a.click()`（不攔的話 jsdom 會對 `blob:` 位址報 navigation not implemented）。
 * **production 的程式碼一行沒有為測試改**：驗的就是它真的走 Blob + `a[download]`。
 */
function captureDownloads() {
  const contents = new Map<Blob, { type: string; text: string }>();
  const urlToBlob = new Map<string, Blob>();
  const downloads: Array<{ filename: string; href: string; type: string; text: string }> = [];
  const revoked: string[] = [];
  const RealBlob = window.Blob;
  let seq = 0;

  class RecordingBlob extends RealBlob {
    constructor(parts: BlobPart[] = [], opts: BlobPropertyBag = {}) {
      super(parts, opts);
      contents.set(this, { type: opts.type ?? '', text: parts.map((p) => String(p)).join('') });
    }
  }

  const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
  const realCreate = url.createObjectURL;
  const realRevoke = url.revokeObjectURL;
  window.Blob = RecordingBlob as unknown as typeof Blob;
  url.createObjectURL = (b: Blob) => {
    const u = `blob:augur-test/${++seq}`;
    urlToBlob.set(u, b);
    return u;
  };
  url.revokeObjectURL = (u: string) => revoked.push(u);
  const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    const href = this.getAttribute('href') ?? '';
    const blob = urlToBlob.get(href);
    const info = blob ? contents.get(blob) : undefined;
    downloads.push({
      filename: this.getAttribute('download') ?? '',
      href,
      type: info?.type ?? '',
      text: info?.text ?? '',
    });
  });

  return {
    downloads,
    revoked,
    restore() {
      clickSpy.mockRestore();
      window.Blob = RealBlob;
      url.createObjectURL = realCreate;
      // 還排在下一個 task 的那次 revoke 可能晚於 restore 才跑。jsdom 本來就沒有這個函式，
      // 還原成 undefined 會讓那個計時器丟錯、染紅**下一支**測試，所以留一個繼續收集的 shim。
      url.revokeObjectURL = realRevoke ?? ((u: string) => revoked.push(u));
    },
  };
}

/** 一份下載的 CSV → 去掉 BOM 與尾端 CRLF 之後的列。 */
function csvLines(text: string): string[] {
  expect(text.charCodeAt(0)).toBe(0xfeff);
  return text.slice(1).replace(/\r\n$/, '').split('\r\n');
}

test('#80 AC-1：按匯出就下載一個 CSV —— 內容是目前畫面上那幾列（套用篩選之後）', async () => {
  mockedHistory.mockResolvedValue({
    raw: [
      histAnn({ id: 1 }),
      histAnn({
        id: 2,
        alertName: 'DiskFull',
        text: 'DiskFull {alertname=DiskFull, pod=db-0, severity=critical} - A=99, B=99',
        data: { values: { A: 99 } },
      }),
    ],
    templates: HIST_TEMPLATES,
  });
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await waitFor(() => expect(view.container.textContent).toContain('db-0 磁碟滿了'));
    // 篩選之後畫面上只剩一列 —— 匯出的就該只有那一列。
    fireEvent.change(view.getByPlaceholderText(/篩選紀錄/), { target: { value: 'api-7f9c' } });
    expect(view.container.querySelectorAll('[data-origin]')).toHaveLength(1);

    fireEvent.click(view.getByTestId('feed-export'));

    expect(cap.downloads).toHaveLength(1);
    const [dl] = cap.downloads;
    expect(dl!.type).toBe('text/csv;charset=utf-8');
    // blob: 位址 —— 檔案是在這個分頁裡生出來的，沒有任何東西離開瀏覽器（AC-5）。
    expect(dl!.href).toMatch(/^blob:/);
    const rows = csvLines(dl!.text);
    expect(rows[0]).toBe('時間（ISO 8601，UTC）,來源,句子');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('api-7f9c 記憶體過高');
    expect(rows[1]).toContain('紀錄');
    expect(rows[1]!.startsWith(new Date(histAnn().time).toISOString())).toBe(true);
    expect(dl!.text).not.toContain('db-0 磁碟滿了');
    // 回收 object URL（排在下一個 task）——不回收的話 blob 活到分頁關掉為止。
    await waitFor(() => expect(cap.revoked).toEqual([dl!.href]));
  } finally {
    cap.restore();
  }
});

test('#80 AC-1／AC-3：檔名含 dashboard uid、panel id 與 UTC 時間，而且只用檔名安全的字元', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await waitFor(() => expect(view.container.textContent).toContain('api-7f9c 記憶體過高'));
    fireEvent.click(view.getByTestId('feed-export'));

    const name = cap.downloads[0]!.filename;
    expect(name).toMatch(/^augur-broadcast-dash-1-panel7-\d{8}T\d{6}Z\.csv$/);
    expect(name).toMatch(/^[A-Za-z0-9_-]+\.csv$/);
  } finally {
    cap.restore();
  }
});

test('#80 AC-3：dashboard uid 兩個來源都取不到時，檔名省略那一段（不長出 undefined）', async () => {
  // 12.3.x 的 alertState 只有數字 dashboardId，而這個 props 也沒有 data.request ——
  // 紀錄因此讀不到（降級成只顯示本分頁的句子），匯出照樣要能按。
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: { state: 'alerting', panelId: 7, dashboardId: 5 } })} />);
    // 沒有 uid 時 rules 端點也打不了，句子退到泛用降級（既有行為）——匯出不受影響。
    await waitFor(() => expect(view.container.textContent).toContain('偵測到告警：告警'));
    fireEvent.click(view.getByTestId('feed-export'));

    const name = cap.downloads[0]!.filename;
    expect(name).toMatch(/^augur-broadcast-panel7-\d{8}T\d{6}Z\.csv$/);
    expect(name).not.toContain('undefined');
  } finally {
    cap.restore();
  }
});

test('#80 AC-1：沒有紀錄時匯的是本分頁念過的句子，來源欄寫「本分頁」', async () => {
  mockedHistory.mockRejectedValue(new Error('403 Forbidden'));
  mockedFetch.mockResolvedValue([{ alertname: 'CPU', severity: 'critical', summary: '本分頁播的' }]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);
    await waitFor(() => expect(view.container.textContent).toContain('本分頁播的'));
    fireEvent.click(view.getByTestId('feed-export'));

    const rows = csvLines(cap.downloads[0]!.text);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('本分頁');
    expect(rows[1]).not.toContain('紀錄,');
    expect(rows[1]).toContain('本分頁播的');
    // 時間欄是 UTC 的 ISO 8601，不是畫面上那個吃 locale 的顯示字串。
    expect(rows[1]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ,/);
  } finally {
    cap.restore();
  }
});

test('#80 AC-2：句子裡的逗號與雙引號在下載的檔案裡已經跳脫（元件走的是同一支 csvCell）', async () => {
  // 摘要樣板是使用者寫的字，`=` 開頭與半形逗號、雙引號都進得了句子。
  mockedHistory.mockResolvedValue({
    raw: [histAnn({ alertName: 'Odd' })],
    templates: new Map([['Odd', { severity: 'warning', summary: '=SUM(1,2) 他說 "完了"' }]]),
  });
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await waitFor(() => expect(view.container.textContent).toContain('=SUM(1,2)'));
    fireEvent.click(view.getByTestId('feed-export'));

    const text = cap.downloads[0]!.text;
    // 句子欄含逗號與雙引號 → 整欄加引號、內部的雙引號加倍。
    expect(text).toContain('""完了""');
    expect(csvLines(text)).toHaveLength(2); // 句子裡的逗號沒有把一列拆成兩列
    // 這一列的句子是「偵測到告警：…」開頭，所以不會加前綴 —— 前綴那一條在 feedCsv 的單元測試
    // 裡逐種字元釘；這裡驗的是**元件真的走了那一支**（同一份跳脫規則）。
    expect(text).toContain(csvCell(`偵測到告警：Odd，嚴重度 warning，目前數值 0.93，=SUM(1,2) 他說 "完了"。`));
  } finally {
    cap.restore();
  }
});

test('#80 AC-4：清單是空的時候匯出鈕 disabled，而且按下去不下載空檔', async () => {
  mockedHistory.mockResolvedValue({ raw: [], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await waitFor(() => expect(view.container.textContent).toContain('這段時間範圍內沒有播報紀錄'));
    const btn = view.getByTestId('feed-export') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    // 這裡驗到的是「按下去沒有下載」這個可觀察的結果 —— 擋住它的是 `disabled`，
    // 不是 `exportFeedRowsAsCsv` 的零列早退：React 依 `disabled` **prop** 決定要不要送
    // click，從 DOM 上拿掉那個屬性也送不進去，所以那一道早退從元件這一側走不到、
    // 本檔也沒有任何一支驗得到它（它是純防禦，拿掉它沒有測試會紅 —— QA #80 實測）。
    fireEvent.click(btn);
    expect(cap.downloads).toEqual([]);
  } finally {
    cap.restore();
  }
});

test('#80 AC-4：有列可匯出時按鈕是啟用的（上一條的對照組）', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);
  const view = render(<MascotPanel {...props({ alertState: OK })} />);
  await waitFor(() => expect(view.container.textContent).toContain('api-7f9c 記憶體過高'));
  expect((view.getByTestId('feed-export') as HTMLButtonElement).disabled).toBe(false);
  // 篩選到沒有任何一列時，按鈕跟著停用（匯出的是「畫面上那幾列」）。
  fireEvent.change(view.getByPlaceholderText(/篩選紀錄/), { target: { value: 'zzz' } });
  expect((view.getByTestId('feed-export') as HTMLButtonElement).disabled).toBe(true);
});

test('#80 AC-5：匯出不打任何端點（零後端）', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);
  const cap = captureDownloads();
  try {
    const view = render(<MascotPanel {...props({ alertState: OK })} />);
    await waitFor(() => expect(view.container.textContent).toContain('api-7f9c 記憶體過高'));
    const historyCalls = mockedHistory.mock.calls.length;
    const rulesCalls = mockedFetch.mock.calls.length;

    fireEvent.click(view.getByTestId('feed-export'));
    await settle();

    expect(cap.downloads).toHaveLength(1);
    expect(mockedHistory.mock.calls).toHaveLength(historyCalls);
    expect(mockedFetch.mock.calls).toHaveLength(rulesCalls);
  } finally {
    cap.restore();
  }
});

test('#80：窄面板（低於 320x180）不顯示匯出鈕 —— 與語音那兩顆同一個門檻，head 不被擠爆', async () => {
  mockedHistory.mockResolvedValue({ raw: [histAnn()], templates: HIST_TEMPLATES });
  mockedFetch.mockResolvedValue([]);
  const narrow = { ...props({ alertState: OK }), width: 300, height: 160 };
  const view = render(<MascotPanel {...narrow} />);
  await waitFor(() => expect(view.container.textContent).toContain('api-7f9c 記憶體過高'));
  expect(view.queryByTestId('feed-export')).toBeNull();
  // 夠大時才出現（同一份 props 只改尺寸）。
  view.rerender(<MascotPanel {...props({ alertState: OK })} />);
  await waitFor(() => expect(view.queryByTestId('feed-export')).not.toBeNull());
});

// ─── #81：清單列標出「這句為什麼沒念」，別名設定寫錯時在編輯模式提示 ─────────────

/**
 * 一定涵蓋「現在」的靜音時段（本地時間的前一小時到後一小時）。
 *
 * 寫死 `00:00-23:59` 的話每天 23:59 那一分鐘會紅；而 `isQuietAt` 的端點規則是
 * 「起點含、終點不含」，跨午夜（例如 23:00-01:00）本來就支援，所以這個算法在任何
 * 時刻都成立。時段的判斷由 `BroadcastDirector.test.ts` 用注入的時鐘逐條驗，
 * 這裡只需要「現在在時段內」這個前提成立。
 */
function quietAroundNow(): string {
  const hour = new Date().getHours();
  const pad = (h: number) => String((h + 24) % 24).padStart(2, '0');
  return `${pad(hour - 1)}:00-${pad(hour + 1)}:00`;
}

/** `[data-suppressed]` 的值，照畫面上的順序。 */
function suppressedMarks(view: { container: HTMLElement }): string[] {
  return Array.from(view.container.querySelectorAll('[data-suppressed]')).map(
    (el) => el.getAttribute('data-suppressed') ?? ''
  );
}

test('#81 AC-1：靜音時段擋下的那一列標 data-suppressed="quiet" 並寫出「靜音時段，未念」', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'QuietOne', severity: 'critical', summary: '時段內燒起來的' }]);
  const view = render(
    <MascotPanel {...props({ alertState: ALERTING, options: { quietHours: quietAroundNow() } })} />
  );

  await waitFor(() => expect(view.container.textContent).toContain('時段內燒起來的'));
  // 標記講的是事實：這一句真的一個字都沒念出來（導播沒有交給播報器）。
  expect(spoken).toEqual([]);
  expect(suppressedMarks(view)).toEqual(['quiet']);
  expect(view.container.textContent).toContain('靜音時段，未念');
});

test('#81 AC-1：抖動抑制擋下的那一列標 data-suppressed="flapping" 並寫出「抖動中，未念」', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'Flappy', severity: 'critical', summary: '一直翻' }]);
  const options = { flappingThreshold: 2, flappingWindowMin: 10 };
  // 門檻 2＝「第 2 次翻轉是最後一次出聲」，所以第 3 次翻轉才被擋下（#64 AC-2）。
  const view = render(<MascotPanel {...props({ alertState: ALERTING, options })} />);
  await waitFor(() => expect(spoken).toHaveLength(1));
  for (const state of [OK, ALERTING, OK]) {
    view.rerender(<MascotPanel {...props({ alertState: { ...state }, options })} />);
    await settle();
  }

  // 四則都在清單上（被抑制的照樣進清單、照樣換表情），但只有最後那一則帶標記。
  await waitFor(() => expect(view.container.querySelectorAll('[data-origin]')).toHaveLength(4));
  expect(spoken).toHaveLength(3);
  expect(suppressedMarks(view)).toEqual(['flapping']);
  expect(view.container.textContent).toContain('抖動中，未念');
});

test('#81 AC-1：沒有被擋下的列不帶 data-suppressed，也不多出任何節點', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'Normal', severity: 'critical', summary: '正常念出來的' }]);
  const view = render(<MascotPanel {...props({ alertState: ALERTING })} />);

  await waitFor(() => expect(spoken).toHaveLength(1));
  await waitFor(() => expect(view.container.querySelectorAll('[data-origin]')).toHaveLength(1));
  const row = view.container.querySelector('[data-origin]')!;
  expect(row.hasAttribute('data-suppressed')).toBe(false);
  // 畫面與先前逐字相同：一列仍然只有「時間」與「句子」兩個 span。
  expect(row.children).toHaveLength(2);
  expect(view.container.textContent).not.toContain('未念');
});

test('#81 AC-3：標記跟著 alertLang —— 英文面板上是英文標記', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'QuietOne', severity: 'critical', summary: 'burning in the window' }]);
  const view = render(
    <MascotPanel
      {...props({ alertState: ALERTING, options: { alertLang: 'en', quietHours: quietAroundNow() } })}
    />
  );

  await waitFor(() => expect(suppressedMarks(view)).toEqual(['quiet']));
  expect(view.container.textContent).toContain('quiet hours, not spoken');
  expect(view.container.textContent).not.toContain('靜音時段');
});

test('#81 AC-1：窄面板（上下堆疊）下標記照樣渲染在那一列裡', async () => {
  mockedFetch.mockResolvedValue([{ alertname: 'QuietOne', severity: 'critical', summary: '時段內燒起來的' }]);
  const narrow = {
    ...props({ alertState: ALERTING, options: { quietHours: quietAroundNow() } }),
    width: 300,
    height: 160,
  };
  const view = render(<MascotPanel {...narrow} />);

  // jsdom 沒有版面計算，所以這一支驗得到的是「窄面板不走另一條渲染路徑」：
  // 標記仍在那一列裡、仍帶 data-suppressed。不折行／不破版由 CSS 負責
  // （`flex-shrink: 0` ＋ `white-space: nowrap`），那一截沒有測試釘得到。
  await waitFor(() => expect(suppressedMarks(view)).toEqual(['quiet']));
  const row = view.container.querySelector('[data-suppressed="quiet"]')!;
  expect(row.textContent).toContain('靜音時段，未念');
  expect(row.textContent).toContain('時段內燒起來的');
});

test('#81 AC-2：編輯模式下列出被略過的別名設定與原因', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(
    <MascotPanel
      {...props({
        alertState: OK,
        request: { app: 'panel-editor' },
        options: { severityAliases: '亂寫, sev2=nonsense' },
      })}
    />
  );

  await settle();
  const notice = view.getByTestId('alias-notice');
  expect(notice.textContent).toContain('2 項');
  expect(notice.textContent).toContain('亂寫');
  expect(notice.textContent).toContain('sev2=nonsense');
  expect(notice.textContent).toContain('缺 `=`');
  expect(notice.textContent).toContain('目標不是已知嚴重度');
});

test('#81 AC-2：觀看模式不顯示那一行（同一份設定，只差 data.request.app）', async () => {
  mockedFetch.mockResolvedValue([]);
  const options = { severityAliases: '亂寫, sev2=nonsense' };
  const view = render(<MascotPanel {...props({ alertState: OK, request: { app: 'dashboard' }, options })} />);
  await settle();
  expect(view.queryByTestId('alias-notice')).toBeNull();

  // 對照組：同一份 props 只把 app 換成 panel-editor，提示就出現 —— 否則這一支只驗得到否定面。
  view.rerender(<MascotPanel {...props({ alertState: OK, request: { app: 'panel-editor' }, options })} />);
  await waitFor(() => expect(view.queryByTestId('alias-notice')).not.toBeNull());
});

test('#81 AC-2：`data.request` 整個缺席時不顯示（退化成觀看模式，牆面螢幕不受干擾）', async () => {
  mockedFetch.mockResolvedValue([]);
  // 真實部署裡 request 會缺（dashboard uid 那次踩過同一個欄位）。誠實記下退化方向：
  // 編輯者少看到一行提示，而不是值班牆上多一行。
  const view = render(
    <MascotPanel {...props({ alertState: OK, options: { severityAliases: '亂寫, sev2=nonsense' } })} />
  );
  await settle();
  expect(view.queryByTestId('alias-notice')).toBeNull();
});

test('#81 AC-2：沒有被略過的項目時，編輯模式下也不顯示那一行', async () => {
  mockedFetch.mockResolvedValue([]);
  const request = { app: 'panel-editor' };
  // 設定正確：三項全部解析成功。
  const view = render(
    <MascotPanel {...props({ alertState: OK, request, options: { severityAliases: 'P1=critical, sev2=warning' } })} />
  );
  await settle();
  expect(view.queryByTestId('alias-notice')).toBeNull();

  // 留空同理（舊 dashboard 的 JSON 根本沒有這個鍵）。
  view.rerender(<MascotPanel {...props({ alertState: OK, request })} />);
  await settle();
  expect(view.queryByTestId('alias-notice')).toBeNull();
});

test('#81 AC-3：編輯模式那一行也跟著 alertLang', async () => {
  mockedFetch.mockResolvedValue([]);
  const view = render(
    <MascotPanel
      {...props({
        alertState: OK,
        request: { app: 'panel-editor' },
        options: { alertLang: 'en', severityAliases: '亂寫, sev2=nonsense' },
      })}
    />
  );

  await settle();
  const notice = view.getByTestId('alias-notice');
  expect(notice.textContent).toContain('2 entries skipped');
  expect(notice.textContent).toContain('no `=`');
  expect(notice.textContent).not.toContain('缺');
});

// ─── #100：別名提示在 Grafana 12 的編輯器裡要出現（data.request.app 不是 panel-editor）──

/**
 * v0.4.0 發版前在 Grafana 12.4.12 實測：`/d/rel030?editPanel=3` 的編輯器裡把
 * `severityAliases` 寫錯，**提示沒有出現**。那個 panel 有 Prometheus query 所以
 * `data.request` 存在 —— 可見 12.x 的編輯器傳進來的 `app` 不是 `'panel-editor'`。
 *
 * 這一族驗的是接線：判定改成「舊的 `app` ∪ 網址的 `editPanel` 等於本 panel 的 `id`」。
 * 轉型與邊界（`'7'` vs `7`、`?editPanel=` 空值）由 `feedNotices.test.ts` 的
 * `isEditPanelParamFor` 逐條釘；網址怎麼讀、怎麼訂閱由 `useEditPanelParam.test.tsx` 釘。
 *
 * **沒有 `jest.mock('@grafana/runtime')`**：jest 下 `locationService` 走的是 memory
 * history，用公開的 `replace()` 擺網址就行（理由寫在 `useEditPanelParam.ts` 的檔頭）。
 * 既有的每一支測試都在「網址是 `/`」的狀態下跑，所以一行斷言都不必改。
 */
describe('#100：編輯模式改看網址上的 editPanel', () => {
  /** 寫錯的設定（兩項都會被略過），與 #81 那幾支同一份。 */
  const BAD_ALIASES = { severityAliases: '亂寫, sev2=nonsense' };
  /** 12.4.12 實測到的狀態：`data.request` 在，但 `app` 不是 `'panel-editor'`。 */
  const REQUEST_NOT_EDITOR = { app: 'dashboard', dashboardUID: 'dash-1' };

  afterEach(() => {
    locationService.replace('/');
  });

  test('AC-1：網址是 /d/<uid>?editPanel=<本 panel 的 id> 時提示出現，即使 app 不是 panel-editor', async () => {
    mockedFetch.mockResolvedValue([]);
    // props() 的 id 是 7。這就是本票的回歸測試：修好之前這一支紅。
    locationService.replace('/d/rel030?editPanel=7');
    const view = render(
      <MascotPanel {...props({ alertState: OK, request: REQUEST_NOT_EDITOR, options: BAD_ALIASES })} />
    );

    await settle();
    const notice = view.getByTestId('alias-notice');
    expect(notice.textContent).toContain('2 項');
    expect(notice.textContent).toContain('亂寫');
    expect(notice.textContent).toContain('sev2=nonsense');
  });

  test('AC-2：觀看模式（網址上沒有 editPanel）不顯示 —— 值班牆上不得多出這一行', async () => {
    mockedFetch.mockResolvedValue([]);
    locationService.replace('/d/rel030?from=now-6h&to=now');
    const view = render(
      <MascotPanel {...props({ alertState: OK, request: REQUEST_NOT_EDITOR, options: BAD_ALIASES })} />
    );

    await settle();
    expect(view.queryByTestId('alias-notice')).toBeNull();
  });

  test('AC-2：editPanel 指向別的 panel 時不顯示（同一片牆上別人開著編輯器）', async () => {
    mockedFetch.mockResolvedValue([]);
    locationService.replace('/d/rel030?editPanel=8');
    const view = render(
      <MascotPanel {...props({ alertState: OK, request: REQUEST_NOT_EDITOR, options: BAD_ALIASES })} />
    );

    await settle();
    expect(view.queryByTestId('alias-notice')).toBeNull();
  });

  test('AC-3：`data.request` 缺席時，連網址寫著本 panel 也不顯示（fail 方向不變）', async () => {
    mockedFetch.mockResolvedValue([]);
    locationService.replace('/d/rel030?editPanel=7');
    // 沒有 query 的 panel 從頭到尾不會有 data.request。新訊號刻意救不了它 ——
    // 救它就等於拆掉這道閘門，而牆面螢幕多一行比編輯者少一行糟。
    const view = render(<MascotPanel {...props({ alertState: OK, options: BAD_ALIASES })} />);

    await settle();
    expect(view.queryByTestId('alias-notice')).toBeNull();
  });

  test('切進／切出編輯器時跟著變 —— 不必等 Grafana 重掛 panel（票上留言 (c)）', async () => {
    mockedFetch.mockResolvedValue([]);
    const panel = <MascotPanel {...props({ alertState: OK, request: REQUEST_NOT_EDITOR, options: BAD_ALIASES })} />;
    const view = render(panel);
    await settle();
    expect(view.queryByTestId('alias-notice')).toBeNull();

    // 同一次掛載內換網址（view.rerender 的是**同一份** props，panel 沒有被卸載）。
    await act(async () => {
      locationService.replace('/d/rel030?editPanel=7');
    });
    await waitFor(() => expect(view.queryByTestId('alias-notice')).not.toBeNull());

    // 關掉編輯器：那一行要消失，否則留在牆上。
    await act(async () => {
      locationService.replace('/d/rel030');
    });
    await waitFor(() => expect(view.queryByTestId('alias-notice')).toBeNull());
  });

  test('舊訊號留著：app 是 panel-editor 而網址沒有 editPanel 時照舊顯示（聯集，不是取代）', async () => {
    mockedFetch.mockResolvedValue([]);
    const view = render(
      <MascotPanel {...props({ alertState: OK, request: { app: 'panel-editor' }, options: BAD_ALIASES })} />
    );

    await settle();
    expect(view.queryByTestId('alias-notice')).not.toBeNull();
  });

  test('編輯器裡但設定全對時仍然不顯示 —— 新訊號只改「在不在編輯模式」，不改「有沒有話要說」', async () => {
    mockedFetch.mockResolvedValue([]);
    locationService.replace('/d/rel030?editPanel=7');
    const view = render(
      <MascotPanel
        {...props({
          alertState: OK,
          request: REQUEST_NOT_EDITOR,
          options: { severityAliases: 'P1=critical, sev2=warning' },
        })}
      />
    );

    await settle();
    expect(view.queryByTestId('alias-notice')).toBeNull();
  });
});
