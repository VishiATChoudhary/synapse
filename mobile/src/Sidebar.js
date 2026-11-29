// The desktop's left column, for wide screens (iPhone Duo open, iPad): every project, its worktrees and their
// agents, with New, Live and Settings below. The chat beside it is the same screen as on a phone.
import { router, usePathname } from 'expo-router';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { rooms } from './rooms';
import { useSynapse } from './store';
import { FONT, R, round, useTheme } from './theme';
import { Display, Mark, Meta, Press, haptic } from './ui';

export const SIDEBAR = 280;

// wide enough for the column and a chat beside it, and tall enough that it is not a phone on its side
export const isWide = ({ width, height }) => width >= 700 && height >= 500;

export function openAgent(id, pathname) {
  haptic.tap();
  if (pathname?.startsWith('/agent/')) router.setParams({ id });
  else router.push(`/agent/${id}`);
}

function Row({ a, active, pathname }) {
  const t = useTheme();
  return (
    <Press onPress={() => openAgent(a.id, pathname)} sink={0.98} accessibilityLabel={a.name}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 10, marginHorizontal: 8, ...round(R.chip), backgroundColor: active ? t.card : 'transparent' }}>
      <Mark color={a.project.color} status={a.status} needs={a.needs} size={8} />
      <Text style={{ flex: 1, fontFamily: active ? FONT.sansMedium : FONT.sans, fontSize: 14, color: t.ink }} numberOfLines={1}>{a.name}</Text>
      {a.needs ? <Meta color={t.sig}>needs you</Meta> : !!a.kind && <Meta color={t.ink3}>{a.kind}</Meta>}
    </Press>
  );
}

function Project({ r, project, pathname }) {
  const t = useTheme();
  const [open, setOpen] = useState(true);
  const activeId = pathname?.startsWith('/agent/') ? decodeURIComponent(pathname.slice(7)) : null;
  const order = (project?.worktrees || []).map((w) => (w.home ? null : w.name));
  const groups = [...new Set([null, ...order, ...r.agents.map((a) => a.worktree || null)])]
    .map((w) => ({ w, list: r.agents.filter((a) => (a.worktree || null) === w) })).filter((g) => g.list.length);
  return (
    <View style={{ marginBottom: 10 }}>
      <Press onPress={() => setOpen(!open)} sink={0.98} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 18 }}>
        <Text style={{ fontFamily: FONT.mono, fontSize: 11, color: t.ink3, width: 10 }}>{open ? '▾' : '▸'}</Text>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: r.color }} />
        <Text style={{ flex: 1, fontFamily: FONT.sansMedium, fontSize: 14, color: t.ink }} numberOfLines={1}>{r.label}</Text>
        <Press onPress={() => router.push({ pathname: '/new', params: { project: r.key } })} hitSlop={8} accessibilityLabel={`New agent in ${r.label}`}>
          <Text style={{ fontFamily: FONT.sans, fontSize: 16, color: t.ink3 }}>+</Text>
        </Press>
      </Press>
      {open && groups.map(({ w, list }) => (
        <View key={w || 'home'}>
          {groups.length > 1 && <Meta color={t.ink3} style={{ paddingHorizontal: 36, paddingTop: 4, paddingBottom: 2 }}>{w || project?.worktrees.find((x) => x.home)?.name || 'main'}</Meta>}
          {list.map((a) => <Row key={a.id} a={a} active={a.id === activeId} pathname={pathname} />)}
        </View>
      ))}
    </View>
  );
}

export function Sidebar() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const { agents, projects, shares = [], mode, access, computer } = useSynapse();
  const list = rooms(projects, agents);
  const needs = agents.filter((a) => a.needs).length;
  const Item = ({ label, note, onPress, strong }) => (
    <Press onPress={onPress} sink={0.98} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 9, paddingHorizontal: 18, gap: 8 }}>
      <Text style={{ flex: 1, fontFamily: strong ? FONT.sansMedium : FONT.sans, fontSize: 14, color: t.ink }}>{label}</Text>
      {!!note && <Meta color={t.sig}>{note}</Meta>}
    </Press>
  );
  return (
    <View style={{ width: SIDEBAR, backgroundColor: t.wash, borderRightWidth: 0.5, borderRightColor: t.rule, paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8 }}>
      <Press onPress={() => router.dismissTo('/')} sink={0.98} style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingHorizontal: 18, paddingBottom: 12 }}>
        <Display style={{ fontSize: 26, lineHeight: 28 }}>Synapse</Display>
        {needs > 0 && <Meta color={t.sig}>{needs} need{needs === 1 ? 's' : ''} you</Meta>}
      </Press>
      {mode === 'account' && access !== 'ok' && <Meta style={{ paddingHorizontal: 18, paddingBottom: 10 }}>{computer ? `Connecting to ${computer}…` : 'No computer yet'}</Meta>}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 12 }}>
        {list.map((r) => <Project key={r.key} r={r} project={projects.find((p) => p.key === r.key)} pathname={pathname} />)}
      </ScrollView>
      <View style={{ borderTopWidth: 0.5, borderTopColor: t.rule, paddingTop: 6 }}>
        <Item label="+ New agent" strong onPress={() => router.push('/new')} />
        <Item label="Live links" note={shares.length ? String(shares.length) : ''} onPress={() => router.push('/live')} />
        <Item label="Settings" onPress={() => router.push('/settings')} />
      </View>
    </View>
  );
}
