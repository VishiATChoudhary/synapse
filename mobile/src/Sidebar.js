// The desktop's sidebar, for the iPhone Duo open: brand, search, then each project with its badge and count and
// its sessions underneath (title, who it is, age), the quiet ones folded under Settled, and the tool row at the
// bottom. Same look as public/workspace.css; the chat beside it is the same screen as on a phone.
import { Image } from 'expo-image';
import { router, usePathname } from 'expo-router';
import { useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { rooms } from './rooms';
import { useSynapse } from './store';
import { useTheme } from './theme';
import { Press, ago, haptic } from './ui';

export { isWide } from './theme';
export const SIDEBAR = 264;

const LOGOS = {
  claude: require('../assets/logos/claude.svg'), codex: require('../assets/logos/codex.svg'), gemini: require('../assets/logos/gemini.svg'),
  antigravity: require('../assets/logos/antigravity.svg'), opencode: require('../assets/logos/opencode.svg'), 'cursor-agent': require('../assets/logos/cursor-agent.svg'),
  copilot: require('../assets/logos/copilot.svg'), amp: require('../assets/logos/amp.svg'), shell: require('../assets/logos/shell.svg'),
};
const TINTED = new Set(['codex', 'opencode', 'cursor-agent', 'copilot', 'shell']); // one-colour marks drawn in the text colour

// an agent's logo, as the desktop shows it beside each session
export function KindLogo({ kind, size = 16 }) {
  const t = useTheme();
  const src = LOGOS[kind];
  if (!src) return <View style={{ width: size, height: size, borderRadius: 4, borderWidth: 1, borderColor: t.ruleStrong }} />;
  return <Image source={src} style={{ width: size, height: size }} contentFit="contain" tintColor={TINTED.has(kind) ? t.ink2 : undefined} />;
}

export function Brand({ size = 18 }) {
  return <Image source={require('../assets/logos/synapse.svg')} style={{ width: size, height: size }} contentFit="contain" />;
}

export function openAgent(id, pathname) {
  haptic.tap();
  if (pathname?.startsWith('/agent/')) router.setParams({ id });
  else router.push(`/agent/${id}`);
}

// what a session is called in the sidebar: what you asked it first, like the desktop
export function titleOf(a) {
  const first = a.messages?.find((m) => m.role === 'user' && !m.tool)?.text;
  return (a.title || a.about || first || a.name || '').replace(/\s+/g, ' ').trim();
}

const initials = (label) => {
  const words = String(label).split(/[\s_.-]+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : String(label).slice(0, 2)).toUpperCase();
};
const tint = (hex, a) => `${hex}${Math.round(a * 255).toString(16).padStart(2, '0')}`;

function Status({ a }) {
  const t = useTheme();
  if (a.needs) return <View style={{ width: 7, height: 7, borderRadius: 4, borderWidth: 1.5, borderColor: t.sig }} />;
  if (a.status === 'busy') return <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: t.sig }} />;
  return a.updatedAt ? <Text style={{ fontSize: 11.5, color: t.ink3 }}>{ago(a.updatedAt)}</Text> : null;
}

function Session({ a, active, pathname }) {
  const t = useTheme();
  const title = titleOf(a);
  return (
    <Press onPress={() => openAgent(a.id, pathname)} sink={0.99} accessibilityLabel={title}
      style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 7, paddingHorizontal: 10, marginVertical: 1, borderRadius: 10, backgroundColor: active ? t.selected : 'transparent' }}>
      <View style={{ marginTop: 1 }}><KindLogo kind={a.kind} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontSize: 13, color: t.ink }} numberOfLines={1}>{title || a.name}</Text>
        {!!title && title !== a.name && <Text style={{ fontSize: 11.5, color: t.ink3, marginTop: 1 }} numberOfLines={1}>{a.name}</Text>}
      </View>
      <View style={{ minWidth: 22, alignItems: 'flex-end', marginTop: 3 }}><Status a={a} /></View>
    </Press>
  );
}

function Project({ r, project, activeId, pathname, q }) {
  const t = useTheme();
  const [open, setOpen] = useState(true);
  const list = q ? r.agents.filter((a) => `${titleOf(a)} ${a.name} ${r.label}`.toLowerCase().includes(q)) : r.agents;
  if (!list.length) return null;
  const home = project?.worktrees?.find((w) => w.home)?.name;
  const order = (project?.worktrees || []).filter((w) => !w.home).map((w) => w.name);
  const key = (a) => (!a.worktree || a.worktree === home ? null : a.worktree); // the main checkout needs no label
  const groups = [...new Set([null, ...order, ...list.map(key)])].map((w) => ({ w, list: list.filter((a) => key(a) === w) }))
    .filter((g) => g.list.length);
  const color = r.color || t.ink2;
  return (
    <View style={{ marginBottom: 10 }}>
      <Press onPress={() => setOpen(!open)} sink={0.99} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 30, paddingVertical: 4, paddingHorizontal: 6, borderRadius: 8 }}>
        <View style={{ width: 20, height: 20, borderRadius: 6, alignItems: 'center', justifyContent: 'center', backgroundColor: tint(color, 0.18) }}>
          <Text style={{ fontSize: 9, fontWeight: '700', letterSpacing: 0.2, color }}>{initials(r.label)}</Text>
        </View>
        <Text style={{ flexShrink: 1, fontSize: 13, fontWeight: '600', color: t.ink }} numberOfLines={1}>{r.label}</Text>
        <Text style={{ flex: 1, fontSize: 11.5, color: t.ink3, textAlign: 'right' }}>{open ? list.length : `${list.length}  ›`}</Text>
      </Press>
      {open && groups.map(({ w, list: rows }) => (
        <View key={w || 'home'}>
          {!!w && <Text style={{ fontSize: 11.5, color: t.ink2, paddingLeft: 16, paddingTop: 4, paddingBottom: 2 }} numberOfLines={1}>⑂ {w}</Text>}
          {rows.map((a) => <Session key={a.id} a={a} active={a.id === activeId} pathname={pathname} />)}
        </View>
      ))}
    </View>
  );
}

function Tool({ label, glyph, onPress, badge }) {
  const t = useTheme();
  return (
    <Press onPress={onPress} hitSlop={6} sink={0.9} accessibilityLabel={label}
      style={{ width: 34, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ fontSize: 16, color: t.ink2 }}>{glyph}</Text>
      {!!badge && <View style={{ position: 'absolute', top: 4, right: 5, width: 6, height: 6, borderRadius: 3, backgroundColor: t.sig }} />}
    </Press>
  );
}

export function Sidebar() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const { agents, projects, shares = [], mode, access, computer, online } = useSynapse();
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const activeId = pathname?.startsWith('/agent/') ? decodeURIComponent(pathname.slice(7)) : null;
  const list = rooms(projects, agents);
  const connected = mode === 'demo' || (online && access === 'ok');
  return (
    <View style={{ width: SIDEBAR, backgroundColor: t.side, borderRightWidth: 1, borderRightColor: t.rule, paddingTop: insets.top, paddingBottom: insets.bottom + 6 }}>
      <View style={{ height: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <Brand />
        <Text style={{ fontSize: 15, fontWeight: '600', letterSpacing: -0.15, color: t.ink }}>Synapse</Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, marginBottom: 10 }}>
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, height: 32, paddingHorizontal: 10, borderRadius: 8, backgroundColor: query ? t.wash : 'transparent' }}>
          <Text style={{ fontSize: 14, color: t.ink2 }}>⌕</Text>
          <TextInput value={query} onChangeText={setQuery} placeholder="Search or jump" placeholderTextColor={t.ink2}
            style={{ flex: 1, fontSize: 13, color: t.ink, paddingVertical: 0, outlineWidth: 0 }} autoCorrect={false} autoCapitalize="none" clearButtonMode="while-editing" />
        </View>
        <Tool label="New session" glyph="✎" onPress={() => router.push('/new')} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 10, paddingBottom: 12 }} keyboardShouldPersistTaps="handled">
        {!connected && mode === 'account' && (
          <Text style={{ fontSize: 12.5, color: t.ink2, paddingHorizontal: 6, paddingBottom: 10 }}>{computer ? (access === 'waiting' ? `Waiting for ${computer} to allow this phone` : `Connecting to ${computer}…`) : 'No computer yet'}</Text>
        )}
        {list.map((r) => <Project key={r.key} r={r} project={projects.find((p) => p.key === r.key)} activeId={activeId} pathname={pathname} q={q} />)}
      </ScrollView>
      <View style={{ flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderTopColor: t.rule, paddingTop: 8, paddingHorizontal: 10, gap: 2 }}>
        <Tool label="All agents" glyph="⊞" onPress={() => router.dismissTo('/')} />
        <Tool label="Live links" glyph="◎" onPress={() => router.push('/live')} badge={shares.length > 0} />
        <Tool label="Settings" glyph="⚙" onPress={() => router.push('/settings')} />
        <View style={{ flex: 1 }} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingRight: 6 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: connected ? t.ok : t.ink3 }} />
          <Text style={{ fontSize: 11.5, color: t.ink3 }} numberOfLines={1}>{mode === 'demo' ? 'Sample' : computer || ''}</Text>
        </View>
      </View>
    </View>
  );
}
