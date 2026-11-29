// The "/" menu above the compose bar: the agent's commands, skills and plugins as its own / menu on the computer
// lists them. Typing "/" (or "$" for a Codex skill) opens it; what follows filters it; a tap fills it in.
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { source } from './store';
import { FONT, R, round, useTheme } from './theme';
import { Meta, Press, haptic } from './ui';

const lists = new Map(); // agent id -> { at, items }

export function useSlash(agentId, text) {
  const [items, setItems] = useState(lists.get(agentId)?.items || null);
  const open = /^[/$][\w:.-]*$/.test(text);
  useEffect(() => {
    if (!open) return;
    const hit = lists.get(agentId);
    if (hit && Date.now() - hit.at < 60_000) { setItems(hit.items); return; }
    let alive = true;
    source.slash(agentId).then((r) => {
      const list = r?.items || [];
      lists.set(agentId, { at: Date.now(), items: list });
      if (alive) setItems(list);
    });
    return () => { alive = false; };
  }, [agentId, open]);
  if (!open) return null;
  const sigil = text[0], q = text.slice(1).toLowerCase();
  const all = (items || []).filter((i) => (i.sigil || '/') === sigil);
  const starts = all.filter((i) => i.name.toLowerCase().startsWith(q));
  const has = all.filter((i) => !i.name.toLowerCase().startsWith(q) && `${i.name} ${i.description}`.toLowerCase().includes(q));
  return { loading: items == null, items: [...starts, ...has].slice(0, 30), sigil };
}

export function SlashMenu({ menu, onPick }) {
  const t = useTheme();
  if (!menu) return null;
  return (
    <View style={{ marginBottom: 6, maxHeight: 280, backgroundColor: t.card, ...round(R.row), overflow: 'hidden',
      shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 14, shadowOffset: { width: 0, height: 2 } }}>
      {menu.loading ? <Meta style={{ padding: 14 }}>Asking your computer…</Meta>
        : !menu.items.length ? <Meta style={{ padding: 14 }}>No command matches.</Meta>
        : (
          <ScrollView keyboardShouldPersistTaps="always">
            {menu.items.map((i) => (
              <Press key={`${i.sigil}${i.name}`} sink={0.98} onPress={() => { haptic.pick(); onPick(`${menu.sigil}${i.name} `); }}
                style={{ paddingVertical: 10, paddingHorizontal: 14, gap: 2, borderBottomWidth: 0.5, borderBottomColor: t.rule }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={{ fontFamily: FONT.mono, fontSize: 14, color: t.ink, flexShrink: 1 }} numberOfLines={1}>{menu.sigil}{i.name}</Text>
                  {!!i.source && <Meta color={t.ink3}>{i.source}</Meta>}
                </View>
                {!!i.description && <Meta color={t.ink2} numberOfLines={1}>{i.description}</Meta>}
              </Press>
            ))}
          </ScrollView>
        )}
    </View>
  );
}
