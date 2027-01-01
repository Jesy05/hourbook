import { ClipboardCopy, FileSpreadsheet, FileUp, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatDay, formatNumber, formatPeriod, shortTime } from '../lib/format';
import type { MessageKey } from '../lib/i18n';
import { planImport, type ChangedField, type ImportItem } from '../lib/import/compare';
import { parseSheets, type ParsedSheet } from '../lib/import/sheet';
import { round2 } from '../lib/invoice/hours';
import { useStore } from '../lib/store';
import type { Entry, InvoiceDraft } from '../lib/types';
import { useToast } from './Toast';
import { Button, Card, Field, Modal, Select } from './ui';

const MAX_BYTES = 10 * 1024 * 1024;

const CHANGE_LABEL: Record<ChangedField, MessageKey> = {
  start: 'common.start',
  end: 'common.end',
  hours: 'common.hours',
  description: 'common.description',
  category: 'common.category',
  requestedBy: 'fields.requestedBy',
  project: 'fields.project',
  custom: 'entryFields.custom',
};

/** File picker, checks and review dialog, shared by the Reports page and an open invoice. */
function useImport(draftId?: string) {
  const { t, profile } = useStore();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<{ file: string; sheets: ParsedSheet[] } | null>(null);

  const open = async (file: File | undefined) => {
    if (inputRef.current) inputRef.current.value = '';
    if (!file || !profile || busy) return;
    const fail = (key: MessageKey) => toast(t(key), { tone: 'info' });
    if (/\.pdf$/i.test(file.name)) return fail('import.pdf');
    if (!/\.(xlsx|csv)$/i.test(file.name)) return fail('import.badType');
    if (file.size > MAX_BYTES) return fail('import.tooBig');
    setBusy(true);
    try {
      const { readFile } = await import('../lib/import/read');
      const template = profile.invoice.templates.find((x) => x.id === profile.invoice.defaultTemplateId);
      const sheets = parseSheets(await readFile(file), template?.dateFormat.startsWith('DD') ?? false);
      if (sheets.length) setFound({ file: file.name, sheets });
      else fail('import.noTable');
    } catch (error) {
      console.error(error);
      fail('import.unreadable');
    } finally {
      setBusy(false);
    }
  };

  const ui = (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".xlsx,.csv"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => void open(e.target.files?.[0])}
      />
      {found && <ImportReview file={found.file} sheets={found.sheets} draftId={draftId} onClose={() => setFound(null)} />}
    </>
  );
  return { open, pick: () => inputRef.current?.click(), busy, ui };
}

/** Button on an open invoice: import a corrected file and update this invoice. */
export function ImportButton({ draftId }: { draftId: string }) {
  const { t } = useStore();
  const { pick, busy, ui } = useImport(draftId);
  return (
    <>
      <Button onClick={pick} disabled={busy} aria-busy={busy}>
        {busy ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <FileUp size={16} aria-hidden="true" />}
        {t('import.button')}
      </Button>
      {ui}
    </>
  );
}

/** Upload area on the Reports page, with instructions to hand to Claude. */
export function ImportCard() {
  const { t } = useStore();
  const toast = useToast();
  const { open, pick, busy, ui } = useImport();
  const [over, setOver] = useState(false);

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(t('import.prompt'));
      toast(t('import.promptCopied'));
    } catch {
      toast(t('invoice.copyFailed'), { tone: 'info' });
    }
  };

  return (
    <Card title={t('import.title')} icon={<FileUp size={20} />}>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void open(e.dataTransfer.files[0]);
        }}
        className={`flex flex-col items-center gap-3 rounded-xl border-2 border-dashed p-6 text-center ${over ? 'border-sky bg-sky-soft' : 'border-line bg-canvas'}`}
      >
        <FileSpreadsheet size={28} className="text-brand" aria-hidden="true" />
        <p className="text-sm">{t('import.drop')}</p>
        <Button variant="primary" onClick={pick} disabled={busy} aria-busy={busy}>
          {busy ? <LoaderCircle size={18} className="animate-spin" aria-hidden="true" /> : <FileUp size={18} aria-hidden="true" />}
          {busy ? t('import.reading') : t('import.choose')}
        </Button>
        <p className="text-xs text-muted">{t('import.dropHint')}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 basis-64 text-sm text-muted">{t('import.promptHint')}</p>
        <Button size="sm" onClick={copyPrompt}>
          <ClipboardCopy size={16} aria-hidden="true" />
          {t('import.promptCopy')}
        </Button>
      </div>
      {ui}
    </Card>
  );
}

function ImportReview({ file, sheets, draftId, onClose }: { file: string; sheets: ParsedSheet[]; draftId?: string; onClose: () => void }) {
  const { t, language, profile, data, importEntries } = useStore();
  const toast = useToast();
  const [sheetIndex, setSheetIndex] = useState(0);
  const sheet = sheets[sheetIndex];
  const plan = useMemo(() => (profile ? planImport(sheet.rows, data.entries, profile) : { items: [], notInFile: [] }), [sheet, data.entries, profile]);
  const [chosen, setChosen] = useState<Set<number>>(new Set());
  useEffect(() => setChosen(new Set(plan.items.filter((i) => i.kind === 'new' || i.kind === 'changed').map((i) => i.line))), [plan]);

  // Invoice drafts whose period has any of the file's dates.
  const drafts = useMemo(
    () =>
      data.drafts.filter(
        (d): d is InvoiceDraft =>
          d.type === 'invoice' && d.profileId === profile?.id && (draftId ? d.id === draftId : sheet.rows.some((r) => r.date >= d.periodStart && r.date <= d.periodEnd)),
      ),
    [data.drafts, profile, draftId, sheet],
  );
  const [skippedDrafts, setSkippedDrafts] = useState<Set<string>>(new Set());
  if (!profile) return null;

  const of = (...kinds: ImportItem['kind'][]) => plan.items.filter((i) => kinds.includes(i.kind));
  const picked = plan.items.filter((i) => chosen.has(i.line));
  const added = picked.filter((i) => i.kind !== 'changed').map((i) => i.entry);
  const updated = picked.filter((i) => i.kind === 'changed').map((i) => i.entry);
  const targets = drafts.filter((d) => !skippedDrafts.has(d.id));
  const current = draftId ? drafts[0] : undefined;
  const outside = current ? picked.filter((i) => i.entry.date < current.periodStart || i.entry.date > current.periodEnd).length : 0;
  const pickedHours = round2(added.reduce((sum, e) => sum + e.seconds / 3600, 0));
  const nothing = added.length + updated.length === 0;

  const toggle = (line: number, on: boolean) =>
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) next.add(line);
      else next.delete(line);
      return next;
    });

  const save = () => {
    const undo = importEntries(added, updated, targets.map((d) => d.id));
    toast(nothing ? t('import.draftsUpdated') : t('import.done', { added: added.length, updated: updated.length }), { action: { label: t('common.undo'), onClick: undo } });
    onClose();
  };

  const rowProps = { chosen, toggle };
  return (
    <Modal
      open
      size="lg"
      title={t('import.reviewTitle')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={nothing && targets.length === 0}>
            {nothing ? t('import.updateOnly') : t('import.save', { count: added.length + updated.length })}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5 text-sm">
        <div className="flex flex-col gap-3">
          <p className="break-words text-muted">{t('import.from', { file, sheet: sheet.name })}</p>
          {sheets.length > 1 && (
            <Field label={t('import.sheet')}>
              {(p) => (
                <Select {...p} value={sheetIndex} onChange={(e) => setSheetIndex(Number(e.target.value))}>
                  {sheets.map((s, i) => (
                    <option key={i} value={i}>
                      {s.name} ({s.rows.length})
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(
              [
                ['import.new', of('new').length],
                ['import.changed', of('changed').length],
                ['import.review', of('review').length],
                ['import.same', of('same', 'repeated').length],
              ] as const
            ).map(([key, count]) => (
              <div key={key} className="rounded-xl border border-line bg-canvas px-3 py-2">
                <dt className="text-xs text-muted">{t(key)}</dt>
                <dd className="tabular text-xl font-bold">{count}</dd>
              </div>
            ))}
          </dl>
          {of('new', 'changed', 'review').length === 0 && <p className="rounded-xl border border-sky/60 bg-sky-soft px-3 py-2 text-ink">{t('import.allSaved')}</p>}
        </div>

        <Group title={t('import.newTitle')} items={of('new')} {...rowProps} />
        <Group title={t('import.changedTitle')} items={of('changed')} {...rowProps} />
        <Group title={t('import.reviewGroup')} hint={t('import.reviewHint')} items={of('review')} {...rowProps} />

        {sheet.problems.length > 0 && (
          <section className="rounded-xl border border-coral bg-coral-soft p-3 text-ink">
            <h3 className="flex items-center gap-2 font-semibold">
              <TriangleAlert size={16} className="shrink-0 text-brand" aria-hidden="true" />
              {t('import.problems', { count: sheet.problems.length })}
            </h3>
            <ul className="mt-2 flex flex-col gap-1">
              {sheet.problems.map((p) => (
                <li key={p.line} className="break-words">
                  {t('import.row', { n: p.line })}: {t(`import.problem.${p.problem}`)} <span className="text-muted">({p.text})</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {of('same', 'repeated').length > 0 && (
          <Details title={t('import.sameTitle', { count: of('same', 'repeated').length })}>
            {of('same', 'repeated').map((i) => (
              <li key={i.line} className="px-3 py-2">
                <EntryText entry={i.existing ?? i.entry} />
                {i.kind === 'repeated' && <span className="text-xs text-muted">{t('import.repeated', { n: i.line })}</span>}
              </li>
            ))}
          </Details>
        )}
        {plan.notInFile.length > 0 && (
          <Details title={t('import.notInFile', { count: plan.notInFile.length })} hint={t('import.notInFileHint')}>
            {plan.notInFile.map((e) => (
              <li key={e.id} className="px-3 py-2">
                <EntryText entry={e} />
              </li>
            ))}
          </Details>
        )}

        {current ? (
          <p className="rounded-xl border border-line bg-canvas px-3 py-2">
            {t('import.updatesThis', { number: current.invoiceNumber })}
            {outside > 0 && ` ${t('import.outside', { count: outside, period: formatPeriod(current.periodStart, current.periodEnd, language) })}`}
            {current.linesManual && ` ${t('import.linesManual')}`}
          </p>
        ) : (
          drafts.length > 0 && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 font-semibold">{t('import.draftsTitle')}</legend>
              {drafts.map((d) => (
                <label key={d.id} className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={!skippedDrafts.has(d.id)}
                    onChange={(e) =>
                      setSkippedDrafts((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.delete(d.id);
                        else next.add(d.id);
                        return next;
                      })
                    }
                    className="mt-0.5 h-4 w-4 shrink-0 accent-tomato"
                  />
                  <span>
                    {d.invoiceNumber} - {formatPeriod(d.periodStart, d.periodEnd, language)}
                    {d.linesManual && <span className="block text-xs text-muted">{t('import.linesManual')}</span>}
                  </span>
                </label>
              ))}
            </fieldset>
          )
        )}
        {added.length > 0 && <p className="text-muted">{t('import.addedHours', { hours: formatNumber(pickedHours, language) })}</p>}
      </div>
    </Modal>
  );
}

function Details({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <details className="rounded-xl border border-line">
      <summary className="cursor-pointer px-3 py-2 font-semibold">{title}</summary>
      {hint && <p className="px-3 pb-2 text-xs text-muted">{hint}</p>}
      <ul className="max-h-56 divide-y divide-line overflow-y-auto border-t border-line">{children}</ul>
    </details>
  );
}

function EntryText({ entry }: { entry: Entry }) {
  const { t, language } = useStore();
  const details = [entry.requestedBy, entry.project, entry.category].filter(Boolean).join(' · ');
  return (
    <span className="block min-w-0">
      <span className="tabular block text-xs text-muted">
        {formatDay(entry.date, language)}
        {entry.start ? ` · ${shortTime(entry.start)} - ${shortTime(entry.end)}` : ''} · {formatNumber(round2(entry.seconds / 3600), language)} h
      </span>
      <span className="block break-words font-medium">{entry.description || t('common.none')}</span>
      {details && <span className="block break-words text-xs text-muted">{details}</span>}
    </span>
  );
}

function Group({ title, hint, items, chosen, toggle }: { title: string; hint?: string; items: ImportItem[]; chosen: Set<number>; toggle: (line: number, on: boolean) => void }) {
  const { t, language, profile } = useStore();
  if (!items.length) return null;

  const value = (entry: Entry, field: ChangedField): string => {
    if (field === 'hours') return formatNumber(round2(entry.seconds / 3600), language);
    if (field === 'start' || field === 'end') return shortTime(entry[field]);
    if (field === 'custom') {
      return (profile?.customFields ?? []).filter((f) => entry.custom?.[f.id] !== undefined).map((f) => `${f.name}: ${String(entry.custom?.[f.id])}`).join(', ');
    }
    return entry[field] ?? '';
  };

  return (
    <section>
      <h3 className="mb-1 font-semibold">{title}</h3>
      {hint && <p className="mb-2 text-xs text-muted">{hint}</p>}
      <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-xl border border-line">
        {items.map((item) => (
          <li key={item.line}>
            <label className="flex cursor-pointer items-start gap-3 px-3 py-2 hover:bg-peach-soft">
              <input type="checkbox" checked={chosen.has(item.line)} onChange={(e) => toggle(item.line, e.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-tomato" />
              <span className="min-w-0 flex-1">
                <EntryText entry={item.entry} />
                {item.existing &&
                  item.changes.map((field) => (
                    <span key={field} className="block break-words text-xs">
                      {t(CHANGE_LABEL[field])}: <s className="text-muted">{value(item.existing!, field) || t('import.empty')}</s> {'->'} <strong>{value(item.entry, field)}</strong>
                    </span>
                  ))}
                {item.notes.map((note) => (
                  <span key={note} className="block break-words text-xs font-medium text-brand">
                    {note === 'hoursMismatch'
                      ? t('import.note.hoursMismatch')
                      : t(`import.note.${note}`, {
                          other: [
                            item.existing?.start ? `${shortTime(item.existing.start)} - ${shortTime(item.existing.end)}` : `${formatNumber(round2((item.existing?.seconds ?? 0) / 3600), language)} h`,
                            item.existing?.description,
                          ]
                            .filter(Boolean)
                            .join(', '),
                        })}
                  </span>
                ))}
              </span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}
