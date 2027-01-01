/**
 * 账号状态行(Trae / WorkBuddy / SenseNova 等处共用,2026-10-30 统一样式)。
 *
 * 用户定案的版式(勿自作主张改结构):
 *   第一行 = 账号状态,**一个账号一个框**(多账号就多个框,不要合并进同一个框);
 *     左:用户名(只写名字,**不写 workbuddy 等渠道名**,且加粗);
 *     右:剩余积分 + 最近到期(SenseNova 换成通用积分池 5h 剩余 + 重置时间)。
 *   刷新按钮 = 2026-10-30 第二轮定案**统一上移到子标题行右端**
 *     (见 `pages/models/ModelsPage.tsx` 的 `useModelsActionPublisher`)。
 *   往下 = 模型目录,再往下 = 配置/添加账号。
 *   **不写说明文字**。
 *
 * 这里只负责账号框;刷新条由各页 publish 到子标题行,不再从这个组件渲染。
 */
import React from "react";

export interface AccountRowRight {
  /** 右侧第一枚徽章的文案(已含数字,如「剩余积分」);null 则不摆该徽章。 */
  key: string;
  value: string;
  /** 第二枚徽章(到期/重置);没有就不摆。 */
  sub?: string | null;
  /**
   * `sub` 用**纯文本**而不是徽章(2026-11-08 SenseNova 一行文本规格):
   * `**5h可用 119,839** 重置 12:45  **周可用 914,851** 重置 11-10`
   * 里两段「重置」不是徽章。缺省 false,其它渠道版式不受影响。
   */
  subPlain?: boolean;
  /** ok=绿 / warn=黄 / bad=红;缺省灰。 */
  tone?: "ok" | "warn" | "bad";
}

export interface AccountRow {
  /** 稳定键(用户名)。 */
  id: string;
  /** 左侧显示的用户名(不拼渠道名)。 */
  label: string;
  /** 左侧小字(如 key 指纹 / 套餐);可省。 */
  note?: string | null;
  /** 右侧徽章;null 表示「没数据」——此时右侧只留空,不要写「未知」占位。
   *  数组用于「有两样都要摆」的场合(SenseNova 的通用池 + 专属池)。 */
  right?: AccountRowRight | AccountRowRight[] | null;
  /** 状态点:ok 绿 / bad 红 / off 灰。 */
  dot?: "ok" | "bad" | "off";
  /**
   * 行内重命名(2026-12-29 用户需求「渠道账号可重命名便于区分」)。
   * 给了这一行才有「改名」入口;不给的行**逐字不变**(SenseNova 等其它页不受影响)。
   * 入参是 trim 后的新显示名;空串 = 清除手动名。保存成功后由调用方重读账号列表。
   */
  onRename?: (next: string) => Promise<void> | void;
  /**
   * 删除该账号（2027-01-01 用户需求「建议在面板上添加删除按钮」）。
   *
   * 给了这一行才有「删除」入口;不给的行**逐字不变**。
   * 入参无参 —— 账号身份由调用方在闭包里带着(row.id 即 username)。
   * 失败时抛错,本组件把消息摆到该行的 warn-line(与改名失败同一位置)。
   */
  onRemove?: () => Promise<void> | void;
}

export interface AccountRowsProps {
  accounts: AccountRow[];
  /** 没有任何账号时的空态(一句话,不要写成长段落)。 */
  emptyText?: string;
  /** 账号框下方的附加内容(如额度读取失败的原因);空态时也会渲染。 */
  footer?: React.ReactNode;
}

/** 单个账号框(2026-12-29 抽出:带 onRename 的行走内编辑态,各自持 state)。 */
function AccountCard({
  a,
  footer,
}: {
  a: AccountRow;
  footer?: React.ReactNode;
}): React.JSX.Element {
  // 行内重命名态(仅 onRename 存在的行):editing / 输入值 / 保存中 / 错误。
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState(a.label);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** 删除中(等后端回执):期间禁用该行的删除按钮。 */
  const [removing, setRemoving] = React.useState(false);
  const rights = a.right == null ? [] : Array.isArray(a.right) ? a.right : [a.right];

  /** 保存:trim 后与原名相同 = 没改,直接收起名(不打后端)。 */
  async function save(): Promise<void> {
    if (!a.onRename) return;
    const next = value.trim();
    if (next === a.label) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await a.onRename(next);
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  /**
   * 删除:二次确认后才真删。
   *
   * ⚠️ 确认文案必须说清**不可恢复**(凭据被移除,要重新登录)—— 用户 2027-01-01
   * 是在渠道页账号行上点的「删除」,这是会清凭据的动作。
   * 确认框里用「显示名 ?? 账号名」,免得用户看到的是一串看不懂的 username。
   */
  async function remove(): Promise<void> {
    if (!a.onRemove || removing) return;
    const name = a.label;
    const ok = window.confirm(
      `删除账号「${name}」？凭据会被移除，需要重新登录，不可恢复。`,
    );
    if (!ok) return;
    setRemoving(true);
    setError(null);
    try {
      await a.onRemove();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="chan-card acct-card">
      <div className="acct-row">
        <div className="acct-row-left">
          <span
            className={a.dot && a.dot !== "off" ? `dot ${a.dot}` : "dot off"}
            aria-hidden="true"
          />
          {a.onRename && editing ? (
            <input
              className="acct-rename-input"
              value={value}
              // 改名入口只在显示名≠username 时出现;预填当前显示名,清空=回落 username。
              placeholder={a.label}
              autoFocus
              disabled={saving}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void save();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(false);
                  setError(null);
                }
              }}
            />
          ) : (
            <span className="acct-name">{a.label}</span>
          )}
          {a.note ? <span className="chan-sub">{a.note}</span> : null}
          {a.onRename && !editing ? (
            <button
              type="button"
              // ⚠️ `btn` 是宿主通用按钮类(带 appearance/font 重置):2027-01-01 用户报
              // 「删除按钮没样式」—— 只挂自有类的按钮在桌面端被宿主渲染成浏览器默认
              // 外观(灰底黑字)。复用 btn 后外观与「全部刷新」等按钮一致,再由
              // .acct-rename-btn / .acct-remove-btn 覆盖细节。
              className="btn btn-sm acct-rename-btn"
              title="改显示名(不影响账号身份;清空=回落用户名)"
              onClick={() => {
                setValue(a.label);
                setError(null);
                setEditing(true);
              }}
            >
              改名
            </button>
          ) : null}
          {/* 删除（2027-01-01 用户需求）。行内改名态不摆 —— 一次只做一件事,
              也避免输入框旁边挂个红按钮误点。 */}
          {a.onRemove && !editing ? (
            <button
              type="button"
              className="btn btn-sm acct-remove-btn"
              title="删除该账号（凭据会被移除，需要重新登录，不可恢复）"
              disabled={removing}
              onClick={() => void remove()}
            >
              {removing ? "删除中…" : "删除"}
            </button>
          ) : null}
        </div>
        <div className="acct-row-right">
          {rights.map((r, i) => (
            <React.Fragment key={`${r.key}-${i}`}>
              <span className={r.tone ? `chan-badge ${r.tone}` : "chan-badge"}>
                {r.key} <b>{r.value}</b>
              </span>
              {r.sub ? (
                <span className={r.subPlain ? "chan-sub acct-inline" : "chan-badge"}>
                  {r.sub}
                </span>
              ) : null}
            </React.Fragment>
          ))}
          {a.onRename && editing ? (
            <span className="acct-rename-actions">
              <button
                type="button"
                className="act-btn"
                disabled={saving}
                onClick={() => void save()}
              >
                {saving ? "保存中…" : "保存"}
              </button>
              <button
                type="button"
                className="act-btn"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
              >
                取消
              </button>
            </span>
          ) : null}
        </div>
      </div>
      {(a.onRename || a.onRemove) && error ? (
        <p className="chan-hint warn-line" role="alert">
          {error}
        </p>
      ) : null}
      {footer}
    </div>
  );
}

/** 账号状态行(第一段):**一个账号一个框**。 */
export function AccountRows({
  accounts,
  emptyText = "暂无账号",
  footer = null,
}: AccountRowsProps): React.JSX.Element {
  if (accounts.length === 0) {
    return (
      <div className="acct-cards">
        <div className="chan-card">
          <p className="chan-empty">{emptyText}</p>
          {footer}
        </div>
      </div>
    );
  }
  return (
    <div className="acct-cards">
      {accounts.map((a) => (
        <AccountCard key={a.id} a={a} footer={footer} />
      ))}
    </div>
  );
}

export interface RefreshBarProps {
  /** 「于 x 前刷新」那行说明;空串则不摆。 */
  note?: string | null;
  /** 正在刷新 → 按钮禁用 + 文案换掉。 */
  busy?: boolean;
  /** 未接入/无凭据 → 禁用。 */
  disabled?: boolean;
  label?: string;
  busyLabel?: string;
  onRefresh: () => void;
}

/** @deprecated 2026-10-30 第二轮定案:**刷新按钮已统一上移到子标题行右端**
 *  (见 `pages/models/ModelsPage.tsx` + `models-action.ts`)。本组件只剩「子页被单独
 *  渲染、拿不到 context」这一种兜底场合;正常路径不要再用它。 */
export function RefreshBar({
  note,
  busy = false,
  disabled = false,
  label = "刷新",
  busyLabel = "刷新中…",
  onRefresh,
}: RefreshBarProps): React.JSX.Element {
  return (
    <div className="chan-action">
      <span className={busy ? "act-note busy" : "act-note"}>{note ?? ""}</span>
      <button
        type="button"
        className="act-btn"
        disabled={busy || disabled}
        onClick={onRefresh}
      >
        {busy ? busyLabel : label}
      </button>
    </div>
  );
}

export default AccountRows;
