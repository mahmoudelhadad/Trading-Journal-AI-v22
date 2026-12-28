import { useState } from 'react';
import { COLORS as C } from '@constants/lists.js';
import { assignSide, customKeys, directionSide, tradeLists } from '@calculations/tradeLists.js';
import type { ListsState } from '@hooks/useLists.js';

const control = { background: C.bg, color: C.text, border: '1px solid ' + C.border, borderRadius: 6, padding: '8px 10px', font: 'inherit' };
const button = { ...control, cursor: 'pointer', fontWeight: 600 };
const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const };

export function TradeListEditor({ lists, save, cancel }: {
  lists: ListsState; save: (next: ListsState) => void; cancel: () => void;
}) {
  const [opened] = useState(() => JSON.stringify(lists));
  const changed = opened !== JSON.stringify(lists);
  const [draft, setDraft] = useState(lists);
  const [key, select] = useState('IntraDaySetup');
  const [name, setName] = useState('');
  const [option, setOption] = useState('');
  const [side, setSide] = useState('Long');
  const fields = [
    ...tradeLists.map(([id, , label]) => ({ id, label })),
    ...customKeys(draft).map(id => ({ id, label: id.slice(7) })),
  ];
  const hidden = draft._hidden ?? [];
  const removed = hidden.includes(key);
  const items = draft[key] ?? [];
  const duplicate = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const taken = fields.some(f => duplicate(f.label, name)) || ['Symbol','Account','Market'].some(v => duplicate(v, name));
  const value = option.trim();
  const exists = items.some(item => duplicate(item, value));
  const pending = !!name.trim() || !!value;
  const known = directionSide(draft, value);
  function choose(id: string) {
    select(id);
    setOption('');
  }
  function create() {
    if (!name.trim() || taken) return;
    const id = 'custom:' + name.trim();
    setDraft({ ...draft, [id]: [] });
    choose(id);
    setName('');
  }
  function add() {
    if (!value || exists) return;
    const next = { ...draft, [key]: [...items, value] };
    setDraft(key === 'Direction' ? assignSide(next, value, side) : next);
    setOption('');
  }
  return (
    <div style={{ padding: 18, color: C.text, fontSize: 12, overflowY: 'auto', maxHeight: '72vh' }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <strong style={{ fontSize: 15 }}>Edit dropdown lists</strong>
        <div style={row}>
          <button style={button} onClick={cancel}>Cancel</button>
          <button disabled={pending || changed} style={{ ...button, opacity: pending || changed ? 0.5 : 1, background: C.blue, color: '#fff' }} onClick={() => save(draft)}>Save lists</button>
        </div>
      </div>
      {changed && <p role="alert" style={{ color: C.red }}>Lists changed while editing. Copy your changes, cancel and reopen to review the latest values.</p>}
      {pending && <p role="status">Add or clear the typed text before saving.</p>}
      <p style={{ color: C.dim }}>Changes apply to future entries. Existing trade values are kept. Symbol and Account are required.</p>
      <div style={{ ...row, marginBlock: 14 }}>
        <input style={{ ...control, flex: 1 }} aria-label="New list name" placeholder="New list name" value={name}
          onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') create(); }} />
        <button disabled={!name.trim() || taken} style={{ ...button, color: C.blue }} onClick={create}>+ Add list</button>
        {taken && <span role="alert">Name already in use</span>}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 32%) 1fr', gap: 14 }}>
        <div style={{ display: 'grid', gap: 4, maxHeight: '44vh', overflowY: 'auto', alignContent: 'start' }}>
          {fields.map(f => (
            <button key={f.id} aria-pressed={key === f.id} onClick={() => choose(f.id)}
              style={{ ...button, textAlign: 'left', overflowWrap: 'anywhere', color: key === f.id ? C.blue : C.text,
                borderColor: key === f.id ? C.blue : C.border }}>
              {f.label}{hidden.includes(f.id) ? ' (hidden)' : ''}
            </button>
          ))}
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ ...row, justifyContent: 'space-between', marginBottom: 10 }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{fields.find(f => f.id === key)?.label}</strong>
            <button style={{ ...button, color: removed ? C.green : C.red }}
              onClick={() => setDraft({ ...draft, _hidden: removed ? hidden.filter(k => k !== key) : [...hidden, key] })}>
              {removed ? 'Restore list' : 'Remove list'}
            </button>
          </div>
          {key === 'Direction' && <p>Trades with prices require a Long or Short direction. Choose a side for each new label.</p>}
          <div style={{ maxHeight: '30vh', overflowY: 'auto' }}>
            {items.map((item, i) => (
              <div key={i} style={{ ...row, padding: '5px 0', borderBottom: '1px solid ' + C.border }}>
                <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{item}</span>
                {key === 'Direction' && item !== directionSide(draft, item) && (directionSide(draft, item) ||
                  <select aria-label={'Side for ' + item} style={control} value=""
                    onChange={e => setDraft(assignSide(draft, item, e.target.value))}>
                    <option value="">Choose side</option><option>Long</option><option>Short</option>
                  </select>)}
                <button style={{ ...button, color: C.red }} aria-label={'Remove ' + item}
                  onClick={() => setDraft({ ...draft, [key]: items.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            ))}
          </div>
          <div style={{ ...row, marginTop: 12 }}>
            <input style={{ ...control, flex: 1, minWidth: 80 }} placeholder="New option" aria-label="New option" value={option}
              onChange={e => setOption(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') add(); }} />
            {key === 'Direction' && <select style={control} aria-label="Calculation side" disabled={!!known}
              value={known || side} onChange={e => setSide(e.target.value)}><option>Long</option><option>Short</option></select>}
            <button style={{ ...button, color: C.green }} disabled={!value || exists} onClick={add}>+ Add option</button>
          </div>
          {exists && <p role="alert">Option already exists</p>}
        </div>
      </div>
    </div>
  );
}
