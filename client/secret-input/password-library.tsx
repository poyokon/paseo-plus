import { useCallback, useRef, useState } from "react";
import { type PluginButtonContentProps, useRpc } from "@getpaseo/plugin/client";
import { ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { addLogin, browseVault, revealLogin, unlockVault, touchVault, lockVault, idleMs, type VaultSnapshot, currentPin, newPinCode, loginForm, loginVault, verifyVault, vaultState, cancelLogin, manageVault, type LoginResult } from "../../shared/vaultwarden";
import { Button, Card, Notice } from "../ui/primitives";
import { fieldFrame } from "../ui/tokens";

const initial = { server: "", email: "", master: "", method: "0" as "0" | "1", pin: "", confirm: "" };
const empty = { name: "", username: "", password: "", site: "" };
type Destination = VaultSnapshot["collections"][number];

export function PasswordLibrary({ theme }: { theme: PluginButtonContentProps["theme"] }) {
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
  const [draft, setDraft] = useState(empty);
  const [target, setTarget] = useState<Destination | null>(null);
  const [creating, setCreating] = useState(false);
  const [visible, show] = useState<{ id: string; password: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const active = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const text = { color: theme.colors.foreground, fontSize: 13 };
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const line = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;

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
    setDraft(empty);
    setCreating(false);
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
    if (!value.success) return setError("请填写 HTTPS 服务器地址、有效邮箱、主密码和四位数字 PIN。");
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
    if (!currentPin.safeParse(pin).success) return setError("请输入当前四位 PIN，旧版请使用原六位 PIN。");
    if (screen === "change" && (!newPinCode.safeParse(form.pin).success || form.pin !== form.confirm || pin === form.pin))
      return setError("请确认新 PIN 为四位数字、两次输入一致且与原 PIN 不同。");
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
    if (!currentPin.safeParse(pin).success) return setError("请输入四位 PIN，旧版请使用原六位 PIN。");
    setPin("");
    const result = await unlock({ pin });
    if ("error" in result) {
      setError({
        invalid: "PIN 不正确，请稍后重试。连续错误 5 次将锁定 15 分钟。",
        limited: "请稍后重试。连续输错 5 次后需等待 15 分钟。",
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
  const uncertain = "无法确认是否保存。请先在 Vaultwarden 核对条目、集合和权限，避免重复新增。";
  const items = data?.items.filter(i =>
    [i.name, i.username, i.site].some(s => s.toLowerCase().includes(search.trim().toLowerCase()))
  ) ?? [];
  function field(label: string, value: string, change: (s: string) => void, secret = false) {
    return <View style={{ gap: 4 }}>
      <Text style={muted}>{label}</Text>
      <View style={fieldFrame(theme)}>
        <TextInput accessibilityLabel={label} value={value} onChangeText={s => { if (activity()) change(s); }}
          editable={!busy} secureTextEntry={secret} autoCapitalize="none" autoCorrect={false}
          style={{ ...text, minHeight: 22, padding: 0 }} />
      </View>
    </View>;
  }
  function button(label: string, action: () => void, primary = false) {
    return <Button theme={theme} label={label} size="sm" disabled={busy}
      variant={primary ? "primary" : "secondary"} onPress={() => { if (activity()) action(); }} />;
  }
  function digits(label: string, value: string, change: (s: string) => void, maxLength = 4) {
    return <View style={{ gap: 4 }}>
      <Text style={muted}>{label}</Text>
      <View style={fieldFrame(theme)}>
        <TextInput accessibilityLabel={label} placeholder={maxLength === 8 ? "验证码" : maxLength === 6 ? "四位 PIN（兼容原六位）" : "四位数字"}
          value={value} maxLength={maxLength} secureTextEntry keyboardType="number-pad" editable={!busy}
          autoCorrect={false} onChangeText={s => { if (activity()) change(s.replace(/[^0-9]/g, "")); }}
          style={{ ...text, minHeight: 24 }} />
      </View>
    </View>;
  }
  const newPin = <>
    {digits("设置四位 PIN", form.pin, pin => edit({ ...form, pin }))}
    {digits("确认新 PIN", form.confirm, confirm => edit({ ...form, confirm }))}
  </>;
  return <View ref={trackPanel} onTouchStart={activity} style={{ flex: 1 }}>
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }}
    contentContainerStyle={{ padding: 14, gap: 10 }}>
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
      {digits("当前 PIN", pin, setPin, 6)}
      {screen === "change" && newPin}
      <View style={line}>
        {button("取消", back)}
        {button(screen === "change" ? "保存新 PIN" : "确认退出", () => void run(updateAccount, "操作未确认，请重新打开密码库。"), true)}
      </View>
    </> : !data ? <>
      <Text style={text}>解锁 Vaultwarden</Text>
      <Text style={muted}>5 分钟无操作自动锁定。连续输错 5 次后需等待 15 分钟。</Text>
      {digits("解锁 PIN", pin, setPin, 6)}
      {button("解锁", () => void run(connect, "无法解锁，请检查 Mac 上的密码库设置。"), true)}
    </> : creating ? <>
      {field("名称", draft.name, name => setDraft({ ...draft, name }))}
      {field("账号", draft.username, username => setDraft({ ...draft, username }))}
      {field("密码", draft.password, password => setDraft({ ...draft, password }), true)}
      {field("网址（可选）", draft.site, site => setDraft({ ...draft, site }))}
      <Text style={muted}>保存位置</Text>
      {button("个人密码库", () => setTarget(null), !target)}
      {data.collections.map(c => <View key={c.collectionId}>
        {button(c.label, () => setTarget(c), target?.collectionId === c.collectionId)}
      </View>)}
      {target && <Notice theme={theme} tone="warning" message={
        "将共享给 " + target.label + " 的授权成员。" + (target.verified ? "" : "写权限将在保存时校验。")
      } />}
      <View style={line}>
        {button("取消", resetForm)}
        {button(target ? "确认共享并保存" : "保存到个人库", () => void run(save, uncertain), true)}
      </View>
    </> : <>
      <View style={line}>
        {button("新增登录", () => { resetForm(); setCreating(true); }, true)}
        {button("刷新", () => void run(refresh, "刷新失败"))}
        {button("锁定", lock)}
        {button("修改 PIN", () => { resetForm(); edit(initial); page("change"); })}
        {button("退出登录", () => { resetForm(); edit(initial); page("logout"); })}
      </View>
      {field("搜索名称、账号或网站", search, s => { show(undefined); setLimit(25); setSearch(s); })}
      <Text style={muted}>{items.length ? items.length + " 条登录" : "没有匹配的登录"}</Text>
      {items.slice(0, limit).map(i => <Card key={i.id} theme={theme} compact>
        <Text style={{ ...text, fontWeight: "600" }}>{i.name}</Text>
        <Text style={muted}>{[i.username, i.site].filter(Boolean).join(" · ")}</Text>
        {visible?.id === i.id && <Text style={text}>{visible.password}</Text>}
        <View style={line}>
          {!!i.username && button("复制账号", () => void copy(i.username))}
          {i.available ? <>
            {visible?.id === i.id ? button("隐藏", () => show(undefined)) :
              button("查看", () => void run(() => password(i.id, false), "密码不可用，请刷新或重新连接。"))}
            {button("复制密码", () => void run(() => password(i.id, true), "密码不可用，请刷新或重新连接。"))}
          </> : <Text style={muted}>密码不可用</Text>}
        </View>
      </Card>)}
      {items.length > limit && button("显示更多", () => setLimit(limit + 25))}
    </>}
    </ScrollView>
  </View>;
}
