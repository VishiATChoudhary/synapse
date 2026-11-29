import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { withConsent } from '../../consent';
import { LinkChips } from '../../LinkChips';
import { MediaStrip } from '../../MediaStrip';
import { RenameSheet } from '../../Rename';
import { Shell } from '../../Shell';
import { SlashMenu, useSlash } from '../../Slash';
import { source, useAgent, useSynapse } from '../../store';
import { KindLogo, titleOf } from '../../Sidebar';
import { FONT, R, round, useDesk, useTheme } from '../../theme';
import { Button, Dots, FadeIn, Mark, Markdown, Meta, Press, haptic } from '../../ui';

const IOS = Platform.OS === 'ios';

function group(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out.at(-1);
    const flow = m.tool && m.text.match(/^\[(Workflow|Agent|Task)(?::\s*(.*?))?\]$/);
    if (flow) { out.push({ flow: { kind: flow[1] === 'Workflow' ? 'Workflow' : 'Agent', what: flow[2] || '' }, ts: m.ts, media: m.media }); continue; }
    if (m.tool && prev?.tools) { prev.tools.push(m.text); if (m.media) prev.media = [...(prev.media || []), ...m.media]; }
    else out.push(m.tool ? { tools: [m.text], ts: m.ts, media: m.media } : m);
  }
  return out;
}

function Tools({ tools }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const many = tools.length > 1;
  return (
    <Pressable onPress={() => many && setOpen(!open)} hitSlop={6} style={{ alignSelf: 'flex-start', maxWidth: '100%', backgroundColor: t.wash, ...round(R.chip), paddingVertical: 7, paddingHorizontal: 12, gap: 4 }}>
      <Meta numberOfLines={open ? undefined : 1}>{many ? `Used ${tools.length} tools` : tools[0].replace(/^\[|\]$/g, '')}{many ? (open ? '  ⌃' : '  ⌄') : ''}</Meta>
      {open && tools.map((x, i) => <Meta key={i} color={t.ink2}>{x.replace(/^\[|\]$/g, '')}</Meta>)}
    </Pressable>
  );
}

// a workflow or subagent the agent started: its own card, running while it is the agent's latest step
function Flow({ flow, running }) {
  const t = useTheme();
  return (
    <View style={{ alignSelf: 'stretch', maxWidth: 720, backgroundColor: t.card, ...round(R.row), paddingVertical: 12, paddingHorizontal: 14, gap: 4, borderLeftWidth: 3, borderLeftColor: running ? t.sig : t.rule }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ fontFamily: FONT.sansMedium, fontSize: 14, color: t.ink }}>{flow.kind}</Text>
        <Meta color={running ? t.sig : t.ink3}>{running ? 'running' : 'done'}</Meta>
        {running && <Dots />}
      </View>
      {!!flow.what && <Meta color={t.ink2} numberOfLines={3}>{flow.what}</Meta>}
    </View>
  );
}

function Message({ m, agentId, last, busy }) {
  const t = useTheme();
  const media = m.media?.length ? <MediaStrip media={m.media} /> : null;
  if (m.flow) return <View style={{ gap: 10 }}><Flow flow={m.flow} running={busy && last} />{media}</View>;
  if (m.tools) return <View style={{ gap: 10 }}><Tools tools={m.tools} />{media}<LinkChips agentId={agentId} text={m.tools.join('\n')} /></View>;
  if (m.role === 'user' && t.desk) return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '88%', gap: 10, marginTop: 8 }}>
      <View style={{ backgroundColor: t.bubble, borderRadius: 18, paddingVertical: 9, paddingHorizontal: 15 }}>
        <Markdown text={m.text} />
      </View>
      {media}
    </View>
  );
  if (m.role === 'user') return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '85%', gap: 10 }}>
      {/* the tucked corner points at the sender, like Messages */}
      <View style={{ backgroundColor: t.ink, ...round(R.bubble), borderBottomRightRadius: 6, paddingVertical: 10, paddingHorizontal: 15 }}>
        <Markdown text={m.text} color={t.onInk} />
      </View>
      {media}
    </View>
  );
  return <View style={{ gap: 10 }}><Markdown text={m.text} />{media}<LinkChips agentId={agentId} text={m.text} /></View>;
}

function Needs({ a }) {
  const t = useTheme();
  return (
    <FadeIn>
      <View style={{ backgroundColor: t.sigWash, ...round(R.card), padding: 16, gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Mark needs size={9} />
          <Text style={{ fontFamily: FONT.sansMedium, fontSize: 14, color: t.sig }}>Needs you</Text>
        </View>
        <Markdown text={a.needs.question} />
        <View style={{ gap: 8 }}>
          {a.needs.options.map((o, i) => <Button key={o} filled={i === 0} onPress={async () => { if (await withConsent()) source.answer(a.id, o); }}>{`${i + 1}. ${o}`}</Button>)}
        </View>
      </View>
    </FadeIn>
  );
}

// the name in the header doubles as the rename button
function Title({ a, onPress }) {
  const t = useTheme();
  return (
    <Press onPress={onPress} disabled={!onPress} sink={0.95} hitSlop={8} accessibilityRole={onPress ? 'button' : 'header'} accessibilityLabel={onPress ? `${a.name}, rename` : a.name}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: 260 }}>
      <Mark color={a.project.color} status={a.status} needs={a.needs} />
      <View style={{ flexShrink: 1 }}>
        <Text style={{ fontFamily: FONT.sansMedium, fontSize: 16, color: t.ink }} numberOfLines={1}>{a.name}{!!onPress && <Text style={{ color: t.ink3, fontSize: 13 }}> ✎</Text>}</Text>
        <Meta numberOfLines={1}>{[a.kind, a.project.label, a.worktree].filter(Boolean).join(' · ')}</Meta>
      </View>
    </Press>
  );
}

const KIND = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', antigravity: 'Antigravity', opencode: 'OpenCode', 'cursor-agent': 'Cursor', copilot: 'Copilot', amp: 'Amp', shell: 'Shell' };

// the desktop's top bar: project / session title, then the session's state
function TopBar({ a, onRename }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const state = a.needs ? ['Needs you', t.sig] : a.status === 'busy' ? ['Working', t.sig] : ['Idle', t.ink3];
  return (
    <View style={{ paddingTop: insets.top, backgroundColor: t.paper }}>
      <View style={{ height: 52, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 18 }}>
        <Press onPress={onRename} sink={0.97} style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 }} accessibilityLabel={`${a.name}, rename`}>
          <Text style={{ fontSize: 15, color: t.ink2, flexShrink: 0, maxWidth: '40%' }} numberOfLines={1}>{a.project.label}{a.worktree ? ` · ${a.worktree}` : ''}</Text>
          <Text style={{ fontSize: 15, color: t.ink3 }}>/</Text>
          <Text style={{ fontSize: 15, fontWeight: '600', color: t.ink, flexShrink: 1 }} numberOfLines={1}>{titleOf(a)}</Text>
        </Press>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: state[1] }} />
          <Text style={{ fontSize: 13, color: t.ink2 }}>{state[0]}</Text>
        </View>
      </View>
    </View>
  );
}

// the desktop's composer: a raised box, the agent underneath, send on the right
function DeskComposer({ a, text, setText, send, busy, ready, menu, bottom }) {
  const t = useTheme();
  return (
    <View style={{ width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 20, paddingTop: 6, paddingBottom: bottom }}>
      <SlashMenu menu={menu} onPick={setText} />
      <View style={{ borderWidth: 1, borderColor: t.ruleStrong, borderRadius: 22, paddingTop: 12, paddingRight: 10, paddingBottom: 8, paddingLeft: 16, backgroundColor: t.card,
        shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 20, shadowOffset: { width: 0, height: 6 } }}>
        <TextInput value={text} onChangeText={setText} multiline placeholder={busy ? 'Queue a prompt. / commands' : 'Ask anything. / commands'} placeholderTextColor={t.ink3}
          style={{ minHeight: 44, maxHeight: 200, fontSize: 15, lineHeight: 22, color: t.ink, paddingTop: 2, paddingRight: 6, outlineWidth: 0 }} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, borderWidth: 1, borderColor: t.rule, borderRadius: 10, paddingVertical: 5, paddingHorizontal: 9 }}>
            <KindLogo kind={a.kind} size={15} />
            <Text style={{ fontSize: 13, color: t.sec }}>{KIND[a.kind] || a.kind}</Text>
          </View>
          <Text style={{ fontSize: 13, color: t.ink2 }}>Live session</Text>
          <View style={{ flex: 1 }} />
          {busy && !ready ? (
            <Press onPress={() => { haptic.tap(); source.stop(a.id); }} sink={0.88} accessibilityLabel="Stop"
              style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: t.ink, alignItems: 'center', justifyContent: 'center' }}>
              <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: t.paper }} />
            </Press>
          ) : (
            <Press onPress={send} disabled={!ready} sink={0.88} accessibilityLabel="Send"
              style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: ready ? t.ink : t.wash, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ fontSize: 16, fontWeight: '600', color: ready ? t.paper : t.ink3 }}>↑</Text>
            </Press>
          )}
        </View>
      </View>
      <Text style={{ fontSize: 12, color: t.ink3, textAlign: 'center', marginTop: 8 }}>Sent straight to this session; while it works, prompts wait in line and go in order.</Text>
    </View>
  );
}

export default function Agent() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams();
  const a = useAgent(id);
  const { listed } = useSynapse();
  const [text, setText] = useState('');
  const [renaming, setRenaming] = useState(null);
  const [keyboard, setKeyboard] = useState(false);
  const desk = useDesk();
  const menu = useSlash(id, a?.shell || a?.inApp === false ? '' : text);
  const scroll = useRef(null);
  const atEnd = useRef(true); // following the end: content that grows or shrinks (images, a shorter reply) keeps the end in view
  const [seen, setSeen] = useState(null); // messages there when the screen opened appear at once, newer ones fade in
  const count = a?.messages.length;
  if (seen == null && a) setSeen(group(a.messages).length);
  useEffect(() => { setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 50); }, [count, a?.needs]);
  useEffect(() => { source.watch(id); return () => source.watch(null); }, [id]);
  useEffect(() => {
    // the compose bar drops its home-indicator padding while the keyboard covers it, and the chat follows to the end
    const show = Keyboard.addListener(IOS ? 'keyboardWillShow' : 'keyboardDidShow', () => { setKeyboard(true); setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 60); });
    const hide = Keyboard.addListener(IOS ? 'keyboardWillHide' : 'keyboardDidHide', () => setKeyboard(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  if (!a) return (
    <View style={{ flex: 1, backgroundColor: t.paper, alignItems: 'center', justifyContent: 'center', padding: 32 }}>
      <Meta>{listed ? 'This chat is no longer on your computer.' : 'Connecting to your computer…'}</Meta>
    </View>
  );
  if (a.shell) return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: t.paper }} behavior={IOS ? 'padding' : undefined} keyboardVerticalOffset={desk ? 0 : insets.top + 44}>
      {desk ? <><Stack.Screen options={{ headerShown: false }} /><TopBar a={a} /></> : <Stack.Screen options={{ headerShown: true, headerTitle: () => <Title a={a} /> }} />}
      <Shell a={a} />
    </KeyboardAvoidingView>
  );
  const busy = a.status === 'busy';
  const ready = !!text.trim();
  const send = async () => {
    if (!ready) return;
    haptic.tap();
    if (!(await withConsent())) return;
    source.send(a.id, text.trim());
    setText('');
  };
  const about = a.about?.trim();
  const bottom = keyboard ? 8 : insets.bottom + 8;
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: t.paper }} behavior={IOS ? 'padding' : undefined} keyboardVerticalOffset={desk ? 0 : insets.top + 44}>
      {desk ? <><Stack.Screen options={{ headerShown: false }} /><TopBar a={a} onRename={() => { haptic.pick(); setRenaming(a); }} /></>
        : <Stack.Screen options={{ headerShown: true, headerTitle: () => <Title a={a} onPress={() => { haptic.pick(); setRenaming(a); }} /> }} />}
      <ScrollView
        ref={scroll} contentContainerStyle={desk ? { width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 20, paddingTop: 8, paddingBottom: 12, gap: 18 } : { padding: 20, paddingBottom: 12, gap: 18 }} scrollEventThrottle={100}
        onScroll={({ nativeEvent: e }) => { atEnd.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 80; }}
        onContentSizeChange={() => { if (atEnd.current) scroll.current?.scrollToEnd({ animated: false }); }}
        keyboardDismissMode={IOS ? 'interactive' : 'on-drag'} keyboardShouldPersistTaps="handled"
      >
        {!!about && !desk && (
          <Pressable onPress={() => setRenaming(a)} style={{ backgroundColor: t.card, ...round(R.row), paddingVertical: 12, paddingHorizontal: 14, gap: 3 }}>
            <Text style={{ fontFamily: FONT.sansMedium, fontSize: 12, color: t.ink3 }}>About</Text>
            <Text style={{ fontFamily: FONT.sans, fontSize: 14, lineHeight: 20, color: t.ink2 }} numberOfLines={3}>{about}</Text>
          </Pressable>
        )}
        {a.messages.length
          ? group(a.messages).map((m, i, all) => {
            const msg = <Message m={m} agentId={a.id} last={i === all.length - 1} busy={busy} />;
            return i < (seen ?? Infinity) ? <View key={i}>{msg}</View> : <FadeIn key={i}>{msg}</FadeIn>;
          })
          : <Meta>No messages yet. Say what to work on.</Meta>}
        {busy && <FadeIn><Dots /></FadeIn>}
        {a.needs && <Needs a={a} />}
      </ScrollView>
      {a.inApp === false ? (
        <View style={{ margin: 12, marginBottom: insets.bottom + 8, backgroundColor: t.card, ...round(R.row), padding: 14 }}>
          <Meta>Runs outside the Synapse app on your computer, so you can only read it here.</Meta>
        </View>
      ) : desk ? (
        <DeskComposer a={a} text={text} setText={setText} send={send} busy={busy} ready={ready} menu={menu} bottom={bottom} />
      ) : (
        <View style={{ paddingHorizontal: 12, paddingTop: 6, paddingBottom: bottom }}>
          <SlashMenu menu={menu} onPick={setText} />
          <View style={{ flexDirection: 'row', alignItems: 'flex-end', backgroundColor: t.card, ...round(24), paddingLeft: 16, paddingRight: 6, paddingVertical: 6, gap: 8,
            shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 12, shadowOffset: { width: 0, height: 2 } }}>
            <TextInput
              value={text} onChangeText={setText} multiline placeholder={busy ? 'Queue a message…' : 'Message'} placeholderTextColor={t.ink3}
              style={{ flex: 1, maxHeight: 140, fontFamily: FONT.sans, fontSize: 16, lineHeight: 21, color: t.ink, paddingTop: 8, paddingBottom: 8, outlineWidth: 0 }}
            />
            {busy && !ready ? (
              <Press onPress={() => { haptic.tap(); source.stop(a.id); }} sink={0.88} accessibilityLabel="Stop"
                style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: t.ink, alignItems: 'center', justifyContent: 'center' }}>
                <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: t.onInk }} />
              </Press>
            ) : (
              <Press onPress={send} disabled={!ready} sink={0.88} accessibilityLabel="Send"
                style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: ready ? t.sig : t.wash, alignItems: 'center', justifyContent: 'center' }}>
                <Text style={{ fontFamily: FONT.sansMedium, fontSize: 18, lineHeight: 20, color: ready ? '#fff' : t.ink3 }}>↑</Text>
              </Press>
            )}
          </View>
        </View>
      )}
      <RenameSheet agent={renaming} onClose={() => setRenaming(null)} />
    </KeyboardAvoidingView>
  );
}
