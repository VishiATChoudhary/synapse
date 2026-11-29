// Chat markdown, drawn with native views (the phone runs no HTML): paragraphs that wrap as one, headings,
// nested lists and task lists, quotes, rules, tables that scroll sideways, fenced code, and inline bold,
// italic, strikethrough, code and links (a tap opens the link in Safari).
import { Linking, ScrollView, Text, View } from 'react-native';
import { FONT, R, round, useTheme } from './theme';

// ---------- blocks ----------

const FENCE = /^\s*(```+|~~~+)\s*([^\n`]*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const ROW = /^\s*\|.*\|\s*$|^[^|]+\|[^|]/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

export function parse(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const f = line.match(FENCE);
    if (f) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(f[1])) body.push(lines[i++]);
      i++;
      out.push({ type: 'code', lang: f[2].trim(), text: body.join('\n') });
      continue;
    }
    const h = line.match(HEADING);
    if (h) { out.push({ type: 'heading', level: h[1].length, text: h[2] }); i++; continue; }
    if (RULE.test(line)) { out.push({ type: 'rule' }); i++; continue; }
    if (ROW.test(line) && i + 1 < lines.length && DIVIDER.test(lines[i + 1])) {
      const head = cells(line), rows = [];
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : 'left'));
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      out.push({ type: 'table', head, rows, align });
      continue;
    }
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !body.length)) body.push(lines[i++].match(QUOTE)?.[1] ?? '');
      out.push({ type: 'quote', blocks: parse(body.join('\n')) });
      continue;
    }
    if (ITEM.test(line)) {
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const m = l.match(ITEM);
        if (m) {
          const task = m[3].match(/^\[([ xX])\]\s+(.*)$/);
          items.push({ depth: Math.floor(m[1].replace(/\t/g, '  ').length / 2), marker: m[2], text: task ? task[2] : m[3], done: task ? task[1] !== ' ' : undefined });
          i++;
        } else if (l.trim() && /^\s+\S/.test(l) && items.length) { items[items.length - 1].text += ` ${l.trim()}`; i++; }
        else if (!l.trim() && lines[i + 1]?.match(ITEM)) i++;
        else break;
      }
      out.push({ type: 'list', items });
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !QUOTE.test(lines[i])
      && !ITEM.test(lines[i]) && !RULE.test(lines[i]) && !(ROW.test(lines[i]) && DIVIDER.test(lines[i + 1] || ''))) {
      // a line ending in two spaces or a backslash is a hard break, otherwise lines join into one paragraph
      const prev = para[para.length - 1];
      para[para.length - 1] = prev.replace(/\\$/, '');
      para.push((/( {2}|\\)$/.test(lines[i - 1]) ? '\n' : ' ') + lines[i].trim());
      i++;
    }
    out.push({ type: 'para', text: para.join('') });
  }
  return out;
}

// ---------- inline ----------

const TOKEN = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*\*([^*]+?)\*\*\*|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\s](?:[^*]*?[^*\s])?)\*|(?<![\w])_([^_\s](?:[^_]*?[^_\s])?)_(?![\w])|!\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|\\([\\`*_{}[\]()#+\-.!|~>])/g;

const open = (url) => { if (/^(https?|mailto):/i.test(url)) Linking.openURL(url).catch(() => {}); };

function inline(text, s, key = 'i') {
  const out = [];
  let last = 0, n = 0;
  for (const m of String(text).matchAll(TOKEN)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<Text key={k} style={s.code}>{m[2].replace(/^ (.*) $/, '$1')}</Text>);
    else if (m[3]) out.push(<Text key={k} style={[s.bold, s.italic]}>{inline(m[3], s, k)}</Text>);
    else if (m[4] || m[5]) out.push(<Text key={k} style={s.bold}>{inline(m[4] || m[5], s, k)}</Text>);
    else if (m[6]) out.push(<Text key={k} style={s.strike}>{inline(m[6], s, k)}</Text>);
    else if (m[7] || m[8]) out.push(<Text key={k} style={s.italic}>{inline(m[7] || m[8], s, k)}</Text>);
    else if (m[10]) { if (m[9]) out.push(<Text key={k} style={s.italic}>{m[9]}</Text>); } // pictures arrive as images under the message
    else if (m[12]) out.push(<Text key={k} style={s.link} onPress={() => open(m[12])} suppressHighlighting={false}>{inline(m[11], s, k)}</Text>);
    else if (m[13] || m[14]) { const u = m[13] || m[14]; out.push(<Text key={k} style={s.link} onPress={() => open(u)}>{u.replace(/^https?:\/\//, '')}</Text>); }
    else if (m[15]) out.push(m[15]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---------- views ----------

function styles(t, color) {
  const desk = t.desk;
  const ink = color || t.ink;
  const body = desk ? { fontSize: 15, lineHeight: 23, color: ink } : { fontFamily: FONT.sans, fontSize: 16, lineHeight: 24, color: ink };
  const bold = desk ? { fontWeight: '600' } : { fontFamily: FONT.sansMedium };
  return {
    desk, ink, body, bold,
    italic: { fontStyle: 'italic' },
    strike: { textDecorationLine: 'line-through', color: t.ink2 },
    code: { fontFamily: desk ? 'Menlo' : FONT.mono, fontSize: body.fontSize - 2, backgroundColor: t.wash, color: ink },
    link: { color: t.sig, textDecorationLine: 'underline' },
    mono: desk ? 'Menlo' : FONT.mono,
    heading: (level) => {
      const size = [0, 22, 19, 17, 16, 15, 15][level] - (desk ? 0 : -1);
      return [body, bold, { fontSize: size, lineHeight: Math.round(size * 1.35), marginTop: level <= 2 ? 10 : 6, letterSpacing: level <= 2 ? -0.2 : 0 }];
    },
  };
}

function Block({ b, s, t, k }) {
  switch (b.type) {
    case 'heading':
      return (
        <View style={b.level <= 2 ? { borderBottomWidth: b.level === 1 ? 1 : 0, borderBottomColor: t.rule, paddingBottom: b.level === 1 ? 6 : 0 } : null}>
          <Text style={s.heading(b.level)}>{inline(b.text, s, k)}</Text>
        </View>
      );
    case 'para':
      return <Text selectable style={s.body}>{inline(b.text, s, k)}</Text>;
    case 'rule':
      return <View style={{ height: 1, backgroundColor: t.rule, marginVertical: 8 }} />;
    case 'quote':
      return (
        <View style={{ borderLeftWidth: 3, borderLeftColor: t.ruleStrong || t.rule, paddingLeft: 12, gap: 8 }}>
          {b.blocks.map((c, i) => <Block key={i} b={c} s={{ ...s, body: { ...s.body, color: t.ink2 } }} t={t} k={`${k}q${i}`} />)}
        </View>
      );
    case 'list': {
      const counters = [];
      return (
        <View style={{ gap: 4 }}>
          {b.items.map((it, i) => {
            const num = /\d/.test(it.marker);
            counters.length = it.depth + 1;
            counters[it.depth] = num ? (counters[it.depth] ?? parseInt(it.marker, 10) - 1) + 1 : undefined;
            const mark = it.done !== undefined ? (it.done ? '☑' : '☐') : num ? `${counters[it.depth]}.` : ['•', '◦', '▪'][it.depth % 3];
            return (
              <View key={i} style={{ flexDirection: 'row', gap: 8, paddingLeft: it.depth * 18 }}>
                <Text style={[s.body, { minWidth: num ? 20 : 10, color: t.ink2, fontVariant: ['tabular-nums'] }]}>{mark}</Text>
                <Text selectable style={[s.body, { flex: 1 }]}>{inline(it.text, s, `${k}l${i}`)}</Text>
              </View>
            );
          })}
        </View>
      );
    }
    case 'table':
      return (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 4 }}>
          <View style={{ borderWidth: 1, borderColor: t.rule, borderRadius: 10, overflow: 'hidden' }}>
            {[b.head, ...b.rows].map((row, r) => (
              <View key={r} style={{ flexDirection: 'row', backgroundColor: r === 0 ? t.wash : 'transparent', borderTopWidth: r ? 1 : 0, borderTopColor: t.rule }}>
                {b.head.map((_, c) => (
                  <View key={c} style={{ width: 150, paddingHorizontal: 10, paddingVertical: 7, borderLeftWidth: c ? 1 : 0, borderLeftColor: t.rule }}>
                    <Text selectable style={[s.body, { fontSize: s.body.fontSize - 1.5, lineHeight: s.body.lineHeight - 3, textAlign: b.align[c] || 'left' }, r === 0 ? s.bold : null]}>
                      {inline(row[c] ?? '', s, `${k}t${r}-${c}`)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case 'code':
      return (
        <View style={s.desk ? { backgroundColor: t.card, borderWidth: 1, borderColor: t.rule, borderRadius: 10, overflow: 'hidden', marginVertical: 4 } : { backgroundColor: t.wash, ...round(R.chip), overflow: 'hidden' }}>
          {(s.desk || b.lang) ? <Text style={{ fontSize: 11.5, color: t.ink2, paddingHorizontal: 12, paddingTop: 8, paddingBottom: s.desk ? 8 : 0, borderBottomWidth: s.desk ? 1 : 0, borderBottomColor: t.rule }}>{b.lang || 'code'}</Text> : null}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 12 }}>
            <Text selectable style={{ fontFamily: s.mono, fontSize: 13, lineHeight: 19, color: s.ink }}>{b.text}</Text>
          </ScrollView>
        </View>
      );
    default:
      return null;
  }
}

export function Markdown({ text, color }) {
  const t = useTheme();
  const s = styles(t, color);
  return (
    <View style={{ gap: 10 }}>
      {parse(text).map((b, i) => <Block key={i} b={b} s={s} t={t} k={`b${i}`} />)}
    </View>
  );
}
