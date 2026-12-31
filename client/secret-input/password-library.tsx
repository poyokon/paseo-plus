import { useCallback, useRef, useState } from "react";
import { type PluginButtonContentProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { CredentialRequest } from "../../shared/secret-input";
import { answerCredential, addLogin, browseVault, revealLogin, unlockVault, touchVault, lockVault, idleMs, type VaultSnapshot, vaultPin, loginForm, loginVault, verifyVault, vaultState, cancelLogin, manageVault, type LoginResult } from "../../shared/vaultwarden";
import { Button, Card, Notice, SearchField, SectionHeader, row } from "../ui/primitives";
import { fieldFrame, font, space, radius, createUiTokens } from "../ui/tokens";

const initial = { server: "", email: "", master: "", method: "0" as "0" | "1", pin: "", confirm: "" };
const empty = { name: "", username: "", password: "", site: "" };
type Destination = VaultSnapshot["collections"][number];

export function PasswordLibrary({ theme, request, inline }: {
  theme: PluginButtonContentProps["theme"]; request?: CredentialRequest; inline?: boolean;
}) {
  const t = createUiTokens(theme);
  const answer = useRpc(answerCredential);
  const requestKey = request && { requestId: request.id, agentId: request.agentId };
  const saving = request?.action === "save";
  const choosing = request?.action === "use";
  const [more, setMore] = useState(false);
  const [detail, setDetail] = useState("");
  const [recent, setRecent] = useState<string[]>([]);
  const [expanded, expand] = useState(!saving);
  const [keyMode, setKeyMode] = useState(request?.kind === "apiKey");
  function blank() {
    return { ...empty, name: saving ? request.name : "", site: saving ? request.site ?? "" : "",
      username: saving ? request.username || (request.kind === "apiKey" ? "API Key" : request.name) : "" };
  }
  const list = useRpc(browseVault);
  const get = useRpc(revealLogin);
  const add = useRpc(addLogin);
  const toast = useToast();
  const unlock = useRpc(unlockVault);
  const touch = useRpc(touchVault);
  const revoke = useRpc(lockVault);
  const inspect = useRpc(vaultState);
  const login = useRpc(loginVault);
  const verify = useRpc(verifyVault);
  const cancel = useRpc(cancelLogin);
  const manage = useRpc(manageVault);
  const [screen, page] = useState<"checking" | "setup" | "unlock" | "otp" | "device" | "change" | "logout" | "offline">("checking");
  const [form, edit] = useState(initial);
  const [otp, setOtp] = useState("");
  const challenge = useRef("");
  const [pin, setPin] = useState("");
  const token = useRef("");
  const deadline = useRef(0);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [data, setData] = useState<VaultSnapshot>();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(25);
  const [draft, setDraft] = useState(blank);
  const [target, setTarget] = useState<Destination | null>(null);
  const [creating, setCreating] = useState(saving);
  const [visible, show] = useState<{ id: string; password: string }>();
  const [error, setError] = useState("");
  const [working, setBusy] = useState(false);
  const busy = working || !!request?.busy;
  const pending = useRef(false);
  const active = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const text = { color: t.foreground, fontSize: font.body };
  const muted = { color: t.muted, fontSize: font.small };
  const line = row;

  const trackPanel = useCallback((node: View | null) => {
    active.current = node !== null;
    if (node) {
      void inspect({}).then(result => {
        if (active.current) page(result === "empty" ? "setup" : result === "ready" ? "unlock" : "offline");
      }, () => { if (active.current) page("offline"); });
    } else {
      if (challenge.current) void cancel({ challenge: challenge.current }).catch(() => {});
      challenge.current = "";
      clearTimeout(timeout.current);
      clearTimeout(idleTimer.current);
      clearTimeout(touchTimer.current);
      const session = token.current;
      token.current = "";
      if (session) void revoke({ session }).catch(() => {});
    }
  }, [revoke, inspect, cancel]);

  function resetForm() {
    setDraft(blank());
    setCreating(saving);
    setKeyMode(request?.kind === "apiKey");
    setDetail("");
    setMore(false);
    expand(!saving);
    setTarget(null);
    setError("");
    show(undefined);
  }
  function lock() {
    resetForm();
    clearTimeout(timeout.current);
    clearTimeout(idleTimer.current);
    clearTimeout(touchTimer.current);
    const session = token.current;
    token.current = "";
    if (session) void revoke({ session }).catch(() => {});
    page("unlock");
    edit(initial);
    setOtp("");
    setPin("");
    setSearch("");
    setRecent([]);
    setData(undefined);
  }
  function valid(session: string) {
    if (!active.current || !session || token.current !== session) return false;
    if (Date.now() < deadline.current) return true;
    lock();
    return false;
  }
  function activity() {
    const session = token.current;
    if (!session) return true;
    if (!valid(session)) return false;
    deadline.current = Date.now() + idleMs;
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(lock, idleMs);
    clearTimeout(touchTimer.current);
    touchTimer.current = setTimeout(() => {
      if (!valid(session)) return;
      void touch({ session }).catch(() => false).then(ok => {
        if (!ok && token.current === session) lock();
      });
    }, 400);
    return true;
  }
  async function handleLogin(result: LoginResult) {
    if (!active.current) {
      if ("challenge" in result) void cancel({ challenge: result.challenge }).catch(() => {});
      return;
    }
    setOtp("");
    if ("challenge" in result) {
      challenge.current = result.challenge;
      page(result.status);
      return;
    }
    challenge.current = "";
    if (result.status === "ready" || result.status === "exists") {
      edit(initial);
      page("unlock");
      toast.show(result.status === "ready" ? "已登录，请用新 PIN 解锁" : "此 Mac 已绑定密码库，请用原 PIN 解锁");
      return;
    }
    page("setup");
    setError(result.status === "busy" ? "登录正在进行，请稍后重试。" :
      result.status === "expired" ? "验证已过期，请重新登录。" :
      "登录失败，请检查服务器、邮箱、主密码和验证方式。若 Mac 提示钥匙串访问，请在本机确认。");
  }
  async function enroll() {
    const value = loginForm.safeParse({ ...form, email: form.email.trim() });
    if (!value.success) return setError("请填写 HTTPS 服务器地址、有效邮箱、主密码和 PIN。");
    if (form.pin !== form.confirm) return setError("两次输入的 PIN 不一致。");
    edit({ ...initial, server: form.server, email: form.email, method: form.method });
    await handleLogin(await login(value.data));
  }
  async function submitOtp() {
    if (!/^[0-9]{6,8}$/.test(otp)) return setError("请输入 6 至 8 位验证码。");
    setOtp("");
    await handleLogin(await verify({ challenge: challenge.current, code: otp }));
  }
  function back() {
    if (challenge.current) void cancel({ challenge: challenge.current }).catch(() => {});
    challenge.current = "";
    edit(initial);
    setOtp("");
    setPin("");
    setError("");
    page(data ? "unlock" : "setup");
  }
  async function updateAccount() {
    const session = token.current;
    if (!vaultPin.safeParse(pin).success) return setError("请输入当前 PIN。");
    if (screen === "change" && (!vaultPin.safeParse(form.pin).success || form.pin !== form.confirm || pin === form.pin))
      return setError("请检查新 PIN 和确认 PIN。");
    setPin("");
    edit(initial);
    const result = await manage(screen === "change" ? { action: "change", session, pin, next: form.pin }
      : { action: "logout", session, pin });
    if (!active.current) return;
    if (result === "invalid") return setError("当前 PIN 不正确。");
    lock();
    if (result !== "ok") return setError(result === "limited" ? "尝试过于频繁，请稍后重试。" : "操作未确认，请重新打开密码库。");
    if (screen === "logout") page("setup");
    toast.show(screen === "logout" ? "已退出登录" : "PIN 已更新，请重新解锁");
  }
  async function connect() {
    if (!vaultPin.safeParse(pin).success) return setError("请输入有效的 PIN。");
    setPin("");
    const result = await unlock({ pin });
    if ("error" in result) {
      setError({
        invalid: "PIN 不正确。",
        limited: "请稍后重试。",
        unavailable: "解锁失败，请检查 Mac 钥匙串和登录状态。",
      }[result.error]);
      return;
    }
    if (!active.current) {
      await revoke(result);
      return;
    }
    token.current = result.session;
    deadline.current = Date.now() + idleMs;
    activity();
    await refresh();
  }
  async function run(task: () => Promise<void>, failure: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    show(undefined);
    try { await task(); }
    catch { setError(failure); }
    finally { pending.current = false; setBusy(false); }
  }
  async function refresh() {
    const session = token.current;
    try {
      const snapshot = await list({ session });
      if (!valid(session)) return;
      setData(snapshot);
      setLimit(25);
    } catch {
      lock();
      setError("连接失败，请检查主机上的 bw、网络和钥匙串。");
    }
  }
  function copy(value: string) {
    return copyText(value).then(() => toast.show("已复制"), () => toast.error("复制失败"));
  }
  async function password(id: string, copyOnly: boolean) {
    const session = token.current;
    const value = await get({ session, id });
    if (!valid(session)) return;
    setRecent(ids => [id, ...ids.filter(i => i !== id)].slice(0, 5));
    if (copyOnly) await copy(value);
    else {
      clearTimeout(timeout.current);
      show({ id, password: value });
      timeout.current = setTimeout(() => show(undefined), 15000);
    }
  }
  async function save() {
    const session = token.current;
    const input = addLogin.input.safeParse({ ...draft, site: draft.site.trim(), session,
      target: target && { organizationId: target.organizationId, collectionId: target.collectionId } });
    if (!input.success) {
      setError("请填写名称、账号和密码。网址可留空，或使用 http:// 或 https:// 开头的完整网址。");
      return;
    }
    if (saving && requestKey) {
      const result = await answer({ ...requestKey, action: "save", login: input.data }).catch(() => "uncertain" as const);
      if (result === "saved") toast.show("凭据已保存");
      else if (result === "unavailable") setError("请检查权限和保存位置。");
      else { toast.error(result === "expired" ? "请求已失效" : uncertain); lock(); }
      return;
    }
    const result = await add(input.data).catch(() => "uncertain" as const);
    if (!valid(session)) return;
    if (result === "unavailable") {
      setError("集合不可用，未保存。请返回列表刷新权限。");
      return;
    }
    resetForm();
    setSearch("");
    if (result === "saved") toast.show("已保存到 " + (target?.label ?? "个人密码库"));
    await refresh();
    if (result === "uncertain") setError(uncertain);
  }
  async function authorize(itemId: string) {
    if (!requestKey || !choosing || !valid(token.current)) return;
    const result = await answer({ ...requestKey, action: "use", session: token.current, itemId });
    if (result === "authorized") toast.show("本会话已获一次性引用，使用前将再次确认");
    else setError(result === "expired" ? "请求已失效" : "无法授权，请检查条目权限或重新解锁。");
  }
  async function reject() {
    if (!requestKey) return;
    const result = await answer({ ...requestKey, action: "reject" });
    if (result !== "rejected") toast.error("请求已失效或正在处理");
    lock();
  }
  const uncertain = "无法确认是否保存。请先在 Vaultwarden 核对条目、集合和权限，避免重复新增。";
  const items = data?.items.filter(i =>
    [i.name, i.username, i.site].some(s => s.toLowerCase().includes(search.trim().toLowerCase()))
  ) ?? [];
  const selected = items.find(i => i.id === detail);
  const recentItems = search ? [] : recent.flatMap(id => items.filter(i => i.id === id));
  const remaining = items.filter(i => !recentItems.includes(i));
  function field(label: string, value: string, change: (s: string) => void, secret = false) {
    return <View style={{ gap: space.xs }}>
      <Text style={muted}>{label}</Text>
      <View style={fieldFrame(theme)}>
        <TextInput accessibilityLabel={label} value={value} onChangeText={s => { if (activity()) change(s); }}
          editable={!busy} secureTextEntry={secret} autoCapitalize="none" autoCorrect={false}
          style={{ ...text, minHeight: space.xl, padding: 0 }} />
      </View>
    </View>;
  }
  function button(label: string, action: () => void, primary = false) {
    return <Button theme={theme} label={label} disabled={busy}
      variant={primary ? "primary" : "secondary"} onPress={() => { if (activity()) action(); }} />;
  }
  function digits(label: string, value: string, change: (s: string) => void, maxLength = 10) {
    return <View style={{ gap: space.xs }}>
      <Text style={muted}>{label}</Text>
      <View style={fieldFrame(theme)}>
        <TextInput accessibilityLabel={label}
          value={value} maxLength={maxLength} secureTextEntry keyboardType="number-pad" editable={!busy}
          autoCorrect={false} onChangeText={s => { if (activity()) change(s.replace(/[^0-9]/g, "")); }}
          style={{ ...text, minHeight: space.xl }} />
      </View>
    </View>;
  }
  const newPin = <>
    {digits(screen === "change" ? "新 PIN" : "PIN", form.pin, pin => edit({ ...form, pin }))}
    {digits("确认 PIN", form.confirm, confirm => edit({ ...form, confirm }))}
  </>;
  function entry(i: VaultSnapshot["items"][number]) {
    const isKey = i.username === "API Key";
    return <View key={i.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm,
      borderBottomColor: t.border, borderBottomWidth: t.stroke.thin, paddingVertical: space.xs }}>
      <Pressable accessibilityRole="button" accessibilityLabel={i.name + " 详情"} disabled={busy}
        onPress={() => { if (activity()) { show(undefined); setDetail(i.id); } }}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center",
          gap: space.md, paddingVertical: space.sm, opacity: pressed ? 0.7 : 1 })}>
        <View style={{ padding: space.sm, borderRadius: radius.medium, backgroundColor: t.accentSoft }}>
          <Icon name={isKey ? "KeyRound" : "UserLock"} size={font.heading} color={t.accent} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
          <Text numberOfLines={1} style={{ ...text, fontWeight: "600" }}>{i.name}</Text>
          <Text numberOfLines={1} style={muted}>{[i.username, i.site].filter(Boolean).join(" · ") || "登录"}</Text>
        </View>
      </Pressable>
      {choosing ? <Icon name="ChevronRight" size={font.title} color={t.muted} /> :
        <Button theme={theme} label="" icon={i.available ? "Copy" : "Lock"} variant="ghost"
          disabled={busy || !i.available} accessibilityLabel={"复制 " + i.name + " 的密码或密钥"}
          onPress={() => { if (activity()) void run(() => password(i.id, true), "无法复制，请刷新重试。"); }} />}
    </View>;
  }
  return <View ref={trackPanel} onTouchStart={activity} style={inline ? { minWidth: 0 } : { flex: 1 }}>
    <ScrollView keyboardShouldPersistTaps="handled" style={inline ? { maxHeight: 420 } : { flex: 1 }}
      contentContainerStyle={{ padding: inline ? space.xs : space.lg, gap: space.md }}>
    {request && <View style={{ gap: space.sm }}>
      <SectionHeader theme={theme} title={(saving ? "保存 " : "使用 ") + request.name}>
        <Button theme={theme} label="拒绝" variant="ghost" disabled={busy}
          onPress={() => void run(reject, "拒绝失败，请重试。")} />
      </SectionHeader>
      <Text style={muted}>Agent 请求 · {request.purpose}</Text>
      {choosing && <Text style={muted}>选择一条凭据。本会话仅获得一次性引用，5 分钟有效，执行前需再次确认。</Text>}
    </View>}
    {!!error && <Notice theme={theme} tone="warning" message={error} />}
    {busy && <Text style={muted}>正在与 Vaultwarden 同步…</Text>}
    {screen === "checking" ? <Text style={muted}>正在检查本机钥匙串…</Text> :
    screen === "offline" ? <Notice theme={theme} tone="warning" message="无法访问 Mac 钥匙串。请确认辅助程序已安装、Mac 已登录，再重新打开密码库。" /> :
    screen === "setup" ? <>
      <Text style={{ ...text, fontWeight: "600" }}>登录 Vaultwarden</Text>
      <Text style={muted}>仅在可信的加密连接上设置。主密码会发送到当前 Mac，验证成功后保存在本机钥匙串。</Text>
      {field("服务器地址（https://）", form.server, server => edit({ ...form, server }))}
      {field("邮箱", form.email, email => edit({ ...form, email }))}
      {field("主密码", form.master, master => edit({ ...form, master }), true)}
      <Text style={muted}>两步验证（按需提示）</Text>
      <View style={line}>
        {button("验证器", () => edit({ ...form, method: "0" }), form.method === "0")}
        {button("邮箱验证码", () => edit({ ...form, method: "1" }), form.method === "1")}
      </View>
      {newPin}
      {button("登录并保存到钥匙串", () => void run(enroll, "登录未确认，请重新打开密码库。"), true)}
    </> : screen === "otp" || screen === "device" ? <>
      <Text style={text}>{screen === "device" ? "新设备验证" : "两步验证"}</Text>
      <Text style={muted}>{screen === "device" || form.method === "1" ? "查看登录邮箱中的验证码。" : "输入验证器中的动态验证码。"}请在两分钟内完成。</Text>
      {digits("验证码", otp, setOtp, 8)}
      <View style={line}>
        {button("取消登录", back)}
        {button("验证并继续", () => void run(submitOtp, "验证未确认，请重新打开密码库。"), true)}
      </View>
    </> : screen === "change" || screen === "logout" ? <>
      <Text style={text}>{screen === "change" ? "修改 PIN" : "退出 Vaultwarden"}</Text>
      {screen === "logout" && <Notice theme={theme} tone="warning" message="将移除本机插件保存的主密码、PIN 和专用登录缓存。远端密码库条目和独立的 bw 登录不受影响。" />}
      {digits("当前 PIN", pin, setPin)}
      {screen === "change" && newPin}
      <View style={line}>
        {button("取消", back)}
        {button(screen === "change" ? "保存新 PIN" : "确认退出", () => void run(updateAccount, "操作未确认，请重新打开密码库。"), true)}
      </View>
    </> : !data ? <>
      {!request && <View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
        <View style={{ backgroundColor: t.accentSoft, borderRadius: radius.large, padding: space.md }}>
          <Icon name="Lock" size={font.heading} color={t.accent} />
        </View>
        <Text style={{ ...text, fontSize: font.title, fontWeight: "600" }}>解锁密码库</Text>
      </View>}
      {digits("PIN", pin, setPin)}
      {button("解锁", () => void run(connect, "无法解锁，请检查 Mac 上的密码库设置。"), true)}
    </> : creating ? <>
      {!saving && <View style={line}>
        {(["账号密码", "API Key"] as const).map((label, idx) =>
          <Button key={label} theme={theme} label={label} selected={keyMode === !!idx} disabled={busy}
            onPress={() => { setKeyMode(!!idx); setDraft({ ...draft, username: idx ? "API Key" : "", password: "" }); }} />)}
      </View>}
      {saving && <Text style={muted}>{[draft.name === request?.name ? "" : draft.name, draft.username, draft.site, target?.label ?? "个人密码库"].filter(Boolean).join(" · ")}</Text>}
      {saving && field(keyMode ? "密钥" : "密码", draft.password, password => setDraft({ ...draft, password }), true)}
      {saving && <Button theme={theme} label={expanded ? "收起详情" : "展开详情"}
        variant="ghost" icon={expanded ? "ChevronUp" : "ChevronDown"} disabled={busy}
        onPress={() => expand(!expanded)} />}
      {expanded && <>
        {field("名称", draft.name, name => setDraft({ ...draft, name }))}
        {(!keyMode || saving) && field("账号", draft.username, username => setDraft({ ...draft, username }))}
        {!saving && field(keyMode ? "密钥" : "密码", draft.password, password => setDraft({ ...draft, password }), true)}
        {field("网址（可选）", draft.site, site => setDraft({ ...draft, site }))}
        <Text style={muted}>保存位置</Text>
        <Button theme={theme} label="个人密码库" selected={!target} disabled={busy} onPress={() => setTarget(null)} />
        {data.collections.map(c => <Button key={c.collectionId} theme={theme} label={c.label}
          selected={target?.collectionId === c.collectionId} disabled={busy} onPress={() => setTarget(c)} />)}
      </>}
      {target && <Notice theme={theme} tone="warning" message={
        "将共享给 " + target.label + " 的授权成员。" + (target.verified ? "" : "写权限将在保存时校验。")
      } />}
      <View style={line}>
        {!saving && button("取消", resetForm)}
        {button(target ? "确认共享并保存" : "保存到个人库", () => void run(save, uncertain), true)}
      </View>
    </> : selected ? <>
      <Button theme={theme} label="返回列表" icon="ChevronLeft" variant="ghost" disabled={busy}
        onPress={() => { show(undefined); setDetail(""); }} />
      <Card theme={theme} compact>
        <Text style={{ ...text, fontSize: font.title, fontWeight: "600" }}>{selected.name}</Text>
        {!!selected.username && <Text style={text}>{selected.username}</Text>}
        {!!selected.site && <Text style={muted}>{selected.site}</Text>}
        {visible?.id === selected.id && <Text style={text}>{visible.password}</Text>}
        {!selected.available && <Text style={muted}>该条目不可用，请在原密码库中查看。</Text>}
        {choosing ? selected.available && button("授权使用一次", () => void run(() => authorize(selected.id), "授权未确认，请检查会话。"), true) :
          <View style={line}>
            {!!selected.username && button("复制账号", () => void copy(selected.username))}
            {selected.available && (visible?.id === selected.id ? button("隐藏", () => show(undefined)) :
              button("查看", () => void run(() => password(selected.id, false), "密码不可用，请刷新。")))}
            {selected.available && button("复制密码", () => void run(() => password(selected.id, true), "密码不可用，请刷新。"))}
          </View>}
      </Card>
    </> : <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <SearchField theme={theme} value={search} accessibilityLabel="搜索凭据" placeholder="搜索名称、账号或网站"
            onChangeText={s => { if (activity()) { setLimit(25); setSearch(s); setMore(false); } }} />
        </View>
        {!choosing && <Button theme={theme} icon="Plus" label="" accessibilityLabel="新增凭据"
          variant="primary" disabled={busy} onPress={() => { resetForm(); setCreating(true); }} />}
        {!choosing && <Button theme={theme} icon="Ellipsis" label="" accessibilityLabel="更多操作"
          variant="ghost" expanded={more} disabled={busy} onPress={() => setMore(!more)} />}
      </View>
      {more && <View style={line}>
        {button("刷新", () => void run(refresh, "刷新失败"))}
        {button("锁定", lock)}
        {button("修改 PIN", () => { resetForm(); edit(initial); page("change"); })}
        <Button theme={theme} variant="danger" disabled={busy} label="退出登录"
          onPress={() => { resetForm(); edit(initial); page("logout"); }} />
      </View>}
      {recentItems.length > 0 && <View><Text style={muted}>最近使用</Text>{recentItems.map(entry)}</View>}
      <View>
        <Text style={muted}>{items.length ? (search ? "搜索结果" : "全部凭据") + " · " + items.length :
          search ? "没有匹配的凭据" : choosing ? "暂无可用凭据" : "密码库为空，点击 ＋ 新增"}</Text>
        {remaining.slice(0, limit).map(entry)}
      </View>
      {remaining.length > limit && button("显示更多", () => setLimit(limit + 25))}
    </>}
    </ScrollView>
  </View>;
}
