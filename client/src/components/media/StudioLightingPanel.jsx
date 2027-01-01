import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, Columns2, GraduationCap, ImageDown, Lightbulb, Plus, Save, Trash2 } from '../icons';
import { useStickyTopOffset } from '../../hooks/useStickyTopOffset';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import {
  LIGHT_LIMITS, LIGHT_ROLES, LIGHT_ROLE_INFO, MAX_STUDIO_LIGHTS, STUDIO_PRESETS, createStudioLight, getPreset,
  kelvinToHex, normalizeLight,
} from '../../lib/studioLighting.js';

// The controls for the studio lighting lab, docked beside the GLB viewer's
// canvas on wide containers and stacked below on narrow ones: presets,
// per-light editing, scene controls, Learn notes, Compare, and saved setups.
// All lighting state lives in the viewer; this panel only renders it.

const GELS = [
  ['#ff3b30', 'Red'], ['#ff9500', 'Orange'], ['#ffd60a', 'Yellow'], ['#34c759', 'Green'],
  ['#08d4ff', 'Cyan'], ['#0a84ff', 'Blue'], ['#bf5af2', 'Violet'], ['#ff2d95', 'Magenta'],
];

const buttonClass = 'port-btn port-btn-secondary gap-1.5 text-xs';
const activeClass = 'ring-1 ring-port-accent';

function Slider({ label, value, min, max, step, onChange, format = (v) => v, disabled = false }) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="w-20 shrink-0 text-port-text-muted">{label}</label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        className="min-w-0 flex-1 accent-port-accent"
      />
      <output htmlFor={id} className="w-14 shrink-0 text-right tabular-nums text-port-text">{format(value)}</output>
    </div>
  );
}

function AccordionSection({ title, summary, open, onToggle, children }) {
  const panelId = useId();
  return (
    <section className="flex flex-col">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={panelId}
        className={`flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-port-bg/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-port-accent ${open ? 'bg-port-bg/40' : ''}`}
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-port-text">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-port-text-muted" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-port-text-muted" aria-hidden="true" />
          )}
          {title}
        </span>
        {summary && (
          <span className="truncate rounded border border-port-border bg-port-bg px-1.5 py-0.5 text-[11px] tabular-nums text-port-text-muted">
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div id={panelId} className="grid grid-cols-1 gap-3 px-3 py-3">
          {children}
        </div>
      )}
    </section>
  );
}

// Top-down map of the rig: the model in the middle, the camera side at the
// bottom, each light placed by its azimuth and distance. Front lights often sit
// behind or beside the camera, so the 3D gizmos alone can miss them.
function LightMap({ lights, selectedId, onSelect, solo }) {
  const size = 112;
  const c = size / 2;
  const maxDistance = LIGHT_LIMITS.distance[1];
  const place = (light) => {
    const az = (light.azimuth * Math.PI) / 180;
    const r = (Math.min(light.distance, maxDistance) / maxDistance) * (c - 12);
    return [c + Math.sin(az) * r, c + Math.cos(az) * r];
  };
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="group" aria-label="Light positions from above" className="shrink-0 rounded-md border border-port-border bg-port-bg">
      {[0.33, 0.66, 1].map((f) => <circle key={f} cx={c} cy={c} r={(c - 12) * f} fill="none" stroke="currentColor" strokeOpacity="0.15" />)}
      <line x1={c} y1={6} x2={c} y2={size - 6} stroke="currentColor" strokeOpacity="0.12" />
      <line x1={6} y1={c} x2={size - 6} y2={c} stroke="currentColor" strokeOpacity="0.12" />
      <rect x={c - 14} y={size - 9} width={28} height={4} rx={1} fill="currentColor" fillOpacity="0.45" />
      <text x={c} y={size - 12} textAnchor="middle" fontSize="7" fill="currentColor" fillOpacity="0.6">camera</text>
      <circle cx={c} cy={c} r={7} fill="currentColor" fillOpacity="0.35" />
      {lights.map((light) => {
        const [x, y] = place(light);
        const lit = light.on && (!solo || solo === light.id) && light.intensity > 0;
        return (
          <g key={light.id} onClick={() => onSelect(light.id)} style={{ cursor: 'pointer' }} role="button" aria-label={`Select ${light.name}`} tabIndex={0} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(light.id); } }}>
            <line x1={c} y1={c} x2={x} y2={y} stroke={light.gel ?? kelvinToHex(light.kelvin)} strokeOpacity={lit ? 0.5 : 0.15} />
            <circle cx={x} cy={y} r={selectedId === light.id ? 6 : 4.5} fill={lit ? (light.gel ?? kelvinToHex(light.kelvin)) : 'none'} stroke={selectedId === light.id ? '#ffffff' : 'currentColor'} strokeOpacity={lit ? 1 : 0.5} strokeWidth={selectedId === light.id ? 1.5 : 1}>
              <title>{`${light.name}: ${Math.round(light.azimuth)}°, elevation ${Math.round(light.elevation)}°`}</title>
            </circle>
          </g>
        );
      })}
    </svg>
  );
}

function LightEditor({ light, onChange, onRemove, onDuplicate, canDuplicate, solo, onSolo, learn }) {
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const update = (patch) => onChange({ ...light, ...patch });
  const roleInfo = LIGHT_ROLE_INFO[light.role];
  return (
    <div className="grid grid-cols-1 gap-2.5 rounded-md border border-port-border bg-port-bg p-2.5" data-testid="studio-light-editor">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={light.on} onChange={(event) => update({ on: event.target.checked })} className="accent-port-accent" aria-label={`${light.name} on`} />
          <span className="font-medium text-port-text">{light.name}</span>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-port-text-muted">Role</span>
          <select value={light.role} onChange={(event) => update({ role: event.target.value })} className="rounded border border-port-border bg-port-card px-1.5 py-0.5 text-port-text" aria-label={`${light.name} role`}>
            {LIGHT_ROLES.map((role) => <option key={role} value={role}>{LIGHT_ROLE_INFO[role].label}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-port-text-muted">Aim</span>
          <select value={light.aim} onChange={(event) => update({ aim: event.target.value })} className="rounded border border-port-border bg-port-card px-1.5 py-0.5 text-port-text" aria-label={`${light.name} aim`}>
            <option value="subject">Model</option>
            <option value="backdrop">Backdrop</option>
          </select>
        </label>
        <span className="flex-1" />
        <button type="button" onClick={() => onSolo(solo ? null : light.id)} aria-pressed={!!solo} className={`${buttonClass} ${solo ? activeClass : ''}`}>
          {solo ? 'Show all' : 'Solo'}
        </button>
        <button type="button" onClick={onDuplicate} disabled={!canDuplicate} className={buttonClass}>Duplicate</button>
        <button
          type="button"
          onClick={() => setConfirmingRemove(true)}
          disabled={confirmingRemove}
          className="port-btn port-btn-danger gap-1.5 text-xs"
          aria-label={`Remove ${light.name}`}
        >
          <Trash2 className="h-3.5 w-3.5" /> Remove
        </button>
      </div>
      {confirmingRemove && (
        <InlineConfirmRow
          question={`Remove ${light.name}?`}
          confirmText="Remove"
          dismissOnEscape
          onConfirm={() => {
            setConfirmingRemove(false);
            onRemove();
          }}
          onCancel={() => setConfirmingRemove(false)}
        />
      )}
      {learn && <p className="text-port-text-muted"><span className="font-medium text-port-text">{roleInfo.label}:</span> {roleInfo.text}</p>}
      <div className="grid grid-cols-1 gap-y-2">
        <Slider label="Intensity" value={light.intensity} min={LIGHT_LIMITS.intensity[0]} max={LIGHT_LIMITS.intensity[1]} step={0.1} onChange={(intensity) => update({ intensity })} format={(v) => v.toFixed(1)} />
        <Slider label="Softness" value={light.softness} min={0} max={1} step={0.05} onChange={(softness) => update({ softness })} format={(v) => `${Math.round(v * 100)}%`} />
        <Slider label="Azimuth" value={light.azimuth} min={-180} max={180} step={1} onChange={(azimuth) => update({ azimuth })} format={(v) => `${Math.round(v)}°`} />
        <Slider label="Elevation" value={light.elevation} min={-90} max={90} step={1} onChange={(elevation) => update({ elevation })} format={(v) => `${Math.round(v)}°`} />
        <Slider label="Distance" value={light.distance} min={LIGHT_LIMITS.distance[0]} max={LIGHT_LIMITS.distance[1]} step={0.1} onChange={(distance) => update({ distance })} format={(v) => `${v.toFixed(1)}×`} />
        <Slider label="Beam" value={light.beam ?? Math.round(28 + light.softness * 27)} min={LIGHT_LIMITS.beam[0]} max={LIGHT_LIMITS.beam[1]} step={1} onChange={(beam) => update({ beam })} format={(v) => `${Math.round(v)}°`} />
        <Slider label="Kelvin" value={light.kelvin} min={LIGHT_LIMITS.kelvin[0]} max={LIGHT_LIMITS.kelvin[1]} step={50} onChange={(kelvin) => update({ kelvin, gel: null })} format={(v) => `${v} K`} disabled={!!light.gel} />
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="w-20 shrink-0 text-port-text-muted">Color</span>
          <span className="inline-block h-5 w-5 rounded border border-port-border" style={{ backgroundColor: light.gel ?? kelvinToHex(light.kelvin) }} aria-hidden="true" />
          <button type="button" onClick={() => update({ gel: null })} aria-pressed={!light.gel} className={`rounded border px-1.5 py-0.5 ${light.gel ? 'border-port-border text-port-text-muted' : 'border-port-accent text-port-text'}`}>
            White
          </button>
          {GELS.map(([hex, name]) => (
            <button
              key={hex}
              type="button"
              onClick={() => update({ gel: hex })}
              aria-label={`${name} gel`}
              aria-pressed={light.gel === hex}
              title={`${name} gel`}
              className={`h-5 w-5 rounded-full border ${light.gel === hex ? 'border-port-text ring-1 ring-port-accent' : 'border-port-border'}`}
              style={{ backgroundColor: hex }}
            />
          ))}
          <input type="color" value={light.gel ?? kelvinToHex(light.kelvin)} onChange={(event) => update({ gel: event.target.value })} aria-label={`${light.name} custom gel color`} className="h-6 w-8 cursor-pointer rounded border border-port-border bg-transparent p-0.5" />
        </div>
      </div>
    </div>
  );
}

export default function StudioLightingPanel({
  setup, onSetupChange, onPreset, selectedId, onSelect, solo, onSolo,
  learn, onToggleLearn, compare, onToggleCompare, onPinCompare,
  showGizmos, onToggleGizmos, onExport, exportError,
  saved, onSave, onLoadSaved, onDeleteSaved, modified, meshReady = true,
}) {
  const [saveName, setSaveName] = useState('');
  const [saveScope, setSaveScope] = useState('model');
  const [openSections, setOpenSections] = useState({
    presets: false,
    lights: true,
    scene: false,
    saved: false,
  });
  const [confirmDeleteSavedId, setConfirmDeleteSavedId] = useState(null);
  const nameId = useId();
  const stickyToolbarRef = useStickyTopOffset();
  const preset = getPreset(setup.presetId);
  const selected = setup.lights.find((light) => light.id === selectedId) ?? setup.lights[0] ?? null;
  const canAdd = setup.lights.length < MAX_STUDIO_LIGHTS;
  const activeLightCount = setup.lights.filter((light) => light.on).length;
  const totalSaved = saved.model.length + saved.global.length;
  const confirmingSaved = [...saved.model, ...saved.global].find((entry) => entry.id === confirmDeleteSavedId) ?? null;

  const toggleSection = (key) => setOpenSections((previous) => ({ ...previous, [key]: !previous[key] }));
  const setLights = (lights) => onSetupChange({ ...setup, lights, presetId: setup.presetId });
  const updateLight = (next) => setLights(setup.lights.map((light) => (light.id === next.id ? normalizeLight(next) : light)));
  const categories = [...new Set(STUDIO_PRESETS.map((entry) => entry.category))];

  const presetSummary = preset ? `${preset.name}${modified ? ' *' : ''}` : 'Custom';
  const sceneSummary = setup.monochrome ? 'Monochrome' : setup.backdrop ? 'Studio backdrop' : 'Transparent';

  return (
    <div className="flex flex-col border-t border-port-border bg-port-card text-xs text-port-text @2xl:border-t-0" data-testid="studio-lighting-panel">
      <div ref={stickyToolbarRef} className="sticky top-0 z-10 flex flex-wrap items-center gap-1.5 border-b border-port-border bg-port-card px-3 py-2.5">
        <span className="mr-1 inline-flex items-center gap-1 font-medium"><Lightbulb className="h-3.5 w-3.5" /> Studio lighting</span>
        <button type="button" onClick={onToggleLearn} aria-pressed={learn} className={`${buttonClass} ${learn ? activeClass : ''}`}>
          <GraduationCap className="h-3.5 w-3.5" /> Learn
        </button>
        <button type="button" onClick={onToggleCompare} disabled={!meshReady && !compare.active} aria-pressed={compare.active} className={`${buttonClass} ${compare.active ? activeClass : ''}`}>
          <Columns2 className="h-3.5 w-3.5" /> {compare.active ? 'End comparison' : 'Compare'}
        </button>
        <button type="button" onClick={onToggleGizmos} aria-pressed={showGizmos} className={`${buttonClass} ${showGizmos ? activeClass : ''}`}>
          Light positions
        </button>
        <span className="flex-1" />
        <button type="button" onClick={onExport} disabled={!meshReady} className={buttonClass}>
          <ImageDown className="h-3.5 w-3.5" /> Export PNG
        </button>
      </div>
      {exportError && <p role="alert" className="border-b border-port-border px-3 py-2 text-port-error">{exportError}</p>}

      {learn && preset && (
        <div className="grid gap-1 border-b border-port-border bg-port-bg px-3 py-2.5" data-testid="studio-learn-note">
          <p className="font-medium">{preset.name}</p>
          <p>{preset.learn.summary}</p>
          <p><span className="font-medium">What to look for:</span> {preset.learn.watch}</p>
          <p><span className="font-medium">In film and music videos:</span> {preset.learn.use}</p>
          <p className="text-port-text-muted">Pick a light below and use Solo to see what it adds on its own. Turn on Light positions to see where each light stands.</p>
        </div>
      )}
      {learn && !preset && (
        <p className="border-b border-port-border bg-port-bg px-3 py-2.5 text-port-text-muted">This is a saved or custom setup. Pick a light to read what its role does, or choose a preset to read its notes.</p>
      )}

      {compare.active && (
        <div className="flex flex-wrap items-center gap-2 border-b border-port-border bg-port-bg px-3 py-2.5" data-testid="studio-compare-note">
          <span><span className="font-medium">A</span> is “{compare.label}”, pinned when you started comparing. <span className="font-medium">B</span> is the live view. Drag the divider on the image, or switch A/B.</span>
          <button type="button" onClick={onPinCompare} disabled={!meshReady} className={buttonClass}>Pin current view as A</button>
        </div>
      )}

      <div className="divide-y divide-port-border">
        <AccordionSection
          title="Presets"
          summary={presetSummary}
          open={openSections.presets}
          onToggle={() => toggleSection('presets')}
        >
          <div className="grid grid-cols-1 gap-1.5">
            {categories.map((category) => (
              <div key={category} className="flex flex-wrap items-center gap-1.5">
                <span className="w-16 shrink-0 text-port-text-muted">{category}</span>
                {STUDIO_PRESETS.filter((entry) => entry.category === category).map((entry) => {
                  const active = setup.presetId === entry.id;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => onPreset(entry.id)}
                      aria-pressed={active}
                      className={`rounded-full border px-2.5 py-1 ${active ? 'border-port-accent bg-port-accent/15 text-port-text' : 'border-port-border text-port-text-muted hover:text-port-text'}`}
                    >
                      {entry.name}{active && modified ? ' *' : ''}
                    </button>
                  );
                })}
              </div>
            ))}
            {!preset && <p className="text-port-text-muted">Custom setup</p>}
          </div>
        </AccordionSection>

        <AccordionSection
          title="Lights"
          summary={`${activeLightCount} active`}
          open={openSections.lights}
          onToggle={() => toggleSection('lights')}
        >
          <div className="flex flex-wrap items-center gap-3">
            <LightMap lights={setup.lights} selectedId={selected?.id ?? null} onSelect={onSelect} solo={solo} />
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" role="group" aria-label="Lights">
              {setup.lights.map((light) => (
                <button
                  key={light.id}
                  type="button"
                  onClick={() => onSelect(light.id)}
                  aria-pressed={selected?.id === light.id}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 ${selected?.id === light.id ? 'border-port-accent text-port-text' : 'border-port-border text-port-text-muted'}`}
                >
                  <span className="inline-block h-2.5 w-2.5 rounded-full border border-port-border" style={{ backgroundColor: light.on ? (light.gel ?? kelvinToHex(light.kelvin)) : 'transparent' }} aria-hidden="true" />
                  {light.name}{light.on ? '' : ' (off)'}
                </button>
              ))}
              <button
                type="button"
                disabled={!canAdd}
                onClick={() => {
                  const next = createStudioLight(setup.lights);
                  setLights([...setup.lights, next]);
                  onSelect(next.id);
                }}
                className={buttonClass}
                title={canAdd ? 'Add a light' : `Up to ${MAX_STUDIO_LIGHTS} lights`}
              >
                <Plus className="h-3.5 w-3.5" /> Add light
              </button>
            </div>
          </div>
          {selected ? (
            <LightEditor
              key={selected.id}
              light={selected}
              onChange={updateLight}
              solo={solo === selected.id}
              onSolo={onSolo}
              learn={learn}
              canDuplicate={canAdd}
              onDuplicate={() => {
                const copy = normalizeLight({ ...selected, id: createStudioLight([]).id, name: `${selected.name} copy`.slice(0, 40) });
                setLights([...setup.lights, copy]);
                onSelect(copy.id);
              }}
              onRemove={() => {
                setLights(setup.lights.filter((light) => light.id !== selected.id));
                if (solo === selected.id) onSolo(null);
              }}
            />
          ) : (
            <p className="text-port-text-muted">No lights. Add a light, or pick a preset.</p>
          )}
        </AccordionSection>

        <AccordionSection
          title="Scene"
          summary={sceneSummary}
          open={openSections.scene}
          onToggle={() => toggleSection('scene')}
        >
          <div className="grid grid-cols-1 gap-y-2">
            <Slider label="Ambient" value={setup.ambient} min={0} max={2} step={0.05} onChange={(ambient) => onSetupChange({ ...setup, ambient })} format={(v) => v.toFixed(2)} />
            <Slider label="Environment" value={setup.environment} min={0} max={2} step={0.05} onChange={(environment) => onSetupChange({ ...setup, environment })} format={(v) => v.toFixed(2)} />
            <Slider label="Exposure" value={setup.exposure} min={0.2} max={3} step={0.05} onChange={(exposure) => onSetupChange({ ...setup, exposure })} format={(v) => `${v.toFixed(2)}×`} />
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <label className="flex items-center gap-2">
                <span className="text-port-text-muted">Backdrop</span>
                <input type="color" value={setup.background} onChange={(event) => onSetupChange({ ...setup, background: event.target.value })} aria-label="Backdrop color" className="h-6 w-8 cursor-pointer rounded border border-port-border bg-transparent p-0.5" />
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={setup.backdrop} onChange={(event) => onSetupChange({ ...setup, backdrop: event.target.checked })} className="accent-port-accent" />
                Studio backdrop
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={setup.monochrome} onChange={(event) => onSetupChange({ ...setup, monochrome: event.target.checked })} className="accent-port-accent" />
                Monochrome
              </label>
            </div>
          </div>
        </AccordionSection>

        <AccordionSection
          title="Saved setups"
          summary={`${totalSaved} saved`}
          open={openSections.saved}
          onToggle={() => toggleSection('saved')}
        >
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!saveName.trim()) return;
              onSave(saveName.trim(), saveScope);
              setSaveName('');
            }}
          >
            <label htmlFor={nameId} className="text-port-text-muted">Save setup</label>
            <input id={nameId} type="text" value={saveName} maxLength={60} onChange={(event) => setSaveName(event.target.value)} placeholder="Name" className="min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 text-port-text" />
            <select value={saveScope} onChange={(event) => setSaveScope(event.target.value)} aria-label="Save for" className="rounded border border-port-border bg-port-bg px-1.5 py-1 text-port-text">
              <option value="model">This model</option>
              <option value="global">All models</option>
            </select>
            <button type="submit" disabled={!saveName.trim()} className={buttonClass}><Save className="h-3.5 w-3.5" /> Save</button>
          </form>
          {(saved.model.length > 0 || saved.global.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {[['This model', saved.model], ['All models', saved.global]].map(([label, list]) => list.length > 0 && (
                <span key={label} className="contents">
                  <span className="text-port-text-muted">{label}:</span>
                  {list.map((entry) => (
                    <span key={entry.id} className="inline-flex items-center overflow-hidden rounded-md border border-port-border">
                      <button type="button" onClick={() => onLoadSaved(entry)} className="px-2 py-1 hover:text-port-text">{entry.name}</button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteSavedId(entry.id)}
                        aria-label={`Delete saved setup ${entry.name}`}
                        className="port-hit-target-24 inline-flex min-h-6 min-w-6 items-center justify-center border-l border-port-border px-1.5 py-1 text-port-text-muted hover:text-port-error pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </span>
              ))}
            </div>
          )}
          {confirmingSaved && (
            <InlineConfirmRow
              question={`Delete saved setup "${confirmingSaved.name}"?`}
              confirmText="Delete"
              dismissOnEscape
              onConfirm={() => {
                onDeleteSaved(confirmingSaved.id);
                setConfirmDeleteSavedId(null);
              }}
              onCancel={() => setConfirmDeleteSavedId(null)}
            />
          )}
          <p className="text-port-text-muted">Saved setups stay in this browser. Azimuth 0° is in front of the model, +90° is to the viewer&apos;s right; elevation +90° is straight above.</p>
        </AccordionSection>
      </div>
    </div>
  );
}
