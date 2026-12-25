import MaintenancePanel from './MaintenancePanel.jsx';
import { useContext, useMemo } from 'react';
import { Clock3, Keyboard, MapPin, Palette, Save } from '../icons';
import FormField from '../ui/FormField';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import PageSkeleton from '../ui/PageSkeleton';
import ListLoadError from '../ui/ListLoadError';
import ThemePickerPanel from '../ThemePickerPanel';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import { useLocalStorageBool } from '../../hooks/useLocalStorageBool.js';
import { openKeyboardHelp } from '../../hooks/useKeyboardHelp.js';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../../lib/a11yKeyboard.js';
import { resolveInstanceAppIcon } from '../../../../server/lib/http/instanceAppIcons.js';
import InstanceAppIconContext from '../InstanceAppIconContext.js';
import { InstanceAppIconCard, refreshAppIconLinks } from './InstanceAppIconCard.jsx';

// Coordinate inputs are free text so a partially-typed "-" or "37." isn't
// clobbered mid-edit; parse + range-check only on save. Both blank = clear.
// Trim first so a whitespace-only field counts as blank (and never coerces to
// Number('  ') === 0, which would pin the same 0,0 this feature guards against).
const isBlank = (v) => v == null || String(v).trim() === '';
const parseCoord = (v) => {
  if (isBlank(v)) return null;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : NaN; // NaN signals "non-empty but not a number"
};

const readForm = (settings) => ({
  timezone: settings?.timezone || '',
  instanceAppIcon: resolveInstanceAppIcon(settings?.instanceAppIcon),
  lat: settings?.location?.lat != null ? String(settings.location.lat) : '',
  lon: settings?.location?.lon != null ? String(settings.location.lon) : '',
});

// Both-or-neither: weather needs a full pair, and a half-set pair would silently mix a custom value
// with the tool's default coordinate. Throws the refusal text; `{ lat: null, lon: null }` clears.
function parseLocation({ lat, lon }) {
  if (isBlank(lat) !== isBlank(lon)) throw new Error('Enter both latitude and longitude, or clear both.');
  const parsedLat = parseCoord(lat);
  const parsedLon = parseCoord(lon);
  if (Number.isNaN(parsedLat) || Number.isNaN(parsedLon)) throw new Error('Latitude and longitude must be numbers.');
  if (parsedLat !== null && (parsedLat < -90 || parsedLat > 90)) throw new Error('Latitude must be between -90 and 90.');
  if (parsedLon !== null && (parsedLon < -180 || parsedLon > 180)) throw new Error('Longitude must be between -180 and 180.');
  return { lat: parsedLat, lon: parsedLon };
}

function validateTimezone(timezone, allTimezones) {
  if (!timezone) throw new Error('Timezone is required.');
  let isValid;
  if (allTimezones.length > 0) {
    isValid = allTimezones.includes(timezone);
  } else {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      isValid = true;
    } catch { isValid = false; }
  }
  if (!isValid) throw new Error('Invalid timezone. Please select a valid IANA timezone.');
  return timezone;
}

export function GeneralTab() {
  const { setIcon } = useContext(InstanceAppIconContext);
  const [singleCharShortcuts, , toggleSingleCharShortcuts] = useLocalStorageBool(SINGLE_CHAR_SHORTCUTS_KEY, true);
  // Each section saves independently (`fields` moves one section's values to the saved
  // snapshot), so an unsaved edit in the other section stays dirty. A failed read keeps the form
  // unsaveable rather than showing an empty baseline.
  const { values, saved, set, state, loadError, retry, save, isSaving, saveErrorFor, clearSaveError, discard, guard: routeGuard } = useSettingsSlice({
    read: readForm,
    guardUnsaved: true,
  });
  const { timezone, lat, lon, instanceAppIcon } = values;
  // Editing a rejected input retires that section's error.
  const setTimezone = (value) => { set('timezone', value); clearSaveError('timezone'); };
  const setLat = (value) => { set('lat', value); clearSaveError('location'); };
  const setLon = (value) => { set('lon', value); clearSaveError('location'); };
  const timezoneError = saveErrorFor('timezone');
  const locationError = saveErrorFor('location');
  const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const allTimezones = useMemo(() => Intl.supportedValuesOf?.('timeZone') ?? [], []);
  const timezoneDirty = timezone !== saved.timezone;
  const locationDirty = lat !== saved.lat || lon !== saved.lon;
  const savingTimezone = isSaving('timezone');
  const savingLocation = isSaving('location');
  const iconDirty = instanceAppIcon !== saved.instanceAppIcon;
  const savingIcon = isSaving('instanceAppIcon');
  const hasDiscardableChanges = (timezoneDirty && !savingTimezone) || (locationDirty && !savingLocation) || (iconDirty && !savingIcon);

  const handleSaveIcon = () => save({
    scope: 'instanceAppIcon',
    fields: ['instanceAppIcon'],
    patch: ({ instanceAppIcon }) => ({ instanceAppIcon }),
    onSaved: (result) => {
      const persisted = resolveInstanceAppIcon(result?.instanceAppIcon);
      refreshAppIconLinks(persisted);
      setIcon(persisted);
    },
    successMessage: 'App icon saved',
    failureLabel: 'Could not save app icon',
  });

  const handleSaveLocation = () => save({
    scope: 'location',
    slicePath: 'location',
    fields: ['lat', 'lon'],
    patch: (submitted) => {
      const { lat: parsedLat, lon: parsedLon } = parseLocation(submitted);
      return { lat: parsedLat, lon: parsedLon };
    },
    normalize: (submitted) => {
      const { lat: parsedLat, lon: parsedLon } = parseLocation(submitted);
      return { ...submitted, lat: parsedLat === null ? '' : String(parsedLat), lon: parsedLon === null ? '' : String(parsedLon) };
    },
    successMessage: (body) => (body.lat === null ? 'Location cleared' : `Location set to ${body.lat}, ${body.lon}`),
    failureLabel: 'Could not save location',
  });

  // `tz` is the explicit pick (the detected-timezone button); otherwise the field's own text.
  const handleSave = (tz) => {
    const tzToSave = tz || detectedTz;
    return save({
      scope: 'timezone',
      fields: ['timezone'],
      patch: () => ({ timezone: validateTimezone(tzToSave, allTimezones) }),
      normalize: (submitted) => ({ ...submitted, timezone: tzToSave }),
      successMessage: `Timezone set to ${tzToSave}`,
      failureLabel: 'Could not save timezone',
    });
  };

  const discardAndExit = () => {
    // A section whose save is still in flight keeps its submitted values: the save settles them.
    discard([...(savingTimezone ? [] : ['timezone']), ...(savingLocation ? [] : ['lat', 'lon']), ...(savingIcon ? [] : ['instanceAppIcon'])]);
    routeGuard.proceed();
  };

  if (state === 'loading') return <PageSkeleton header="none" label="Loading general settings" layout="grid" gridColsClass="sm:grid-cols-2" cards={4} sidebar={false} />;
  if (state === 'load-failed') return <ListLoadError what="general settings" error={loadError} onRetry={retry} />;

  return (
    <section
      aria-labelledby="general-settings-heading"
      data-testid="general-settings-workspace"
      className="@container space-y-4"
    >
      <h2 id="general-settings-heading" className="sr-only">General settings</h2>
      <MaintenancePanel />
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={hasDiscardableChanges}
        question="Discard your unsaved General settings changes?"
        label="Discard unsaved General settings changes"
        onDiscard={discardAndExit}
      />
      <div className="grid grid-cols-1 @min-[52rem]:grid-cols-2 gap-4 items-start">
      <div data-testid="general-timezone-card" className="min-w-0 bg-port-card border border-port-border rounded-xl p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold text-white mb-2">
          <Clock3 size={17} className="text-port-accent shrink-0" aria-hidden="true" />
          Timezone
        </h3>
        <p className="text-sm text-gray-400 mb-4">
          Used for recurring schedules, scheduled times, and digest dates.
        </p>
        <FormField
          label="Timezone (IANA)"
          labelClassName="sr-only"
          className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3"
        >
          <input
            id="timezone-input"
            type="text"
            value={timezone}
            onChange={e => setTimezone(e.target.value)}
            disabled={savingTimezone}
            placeholder={detectedTz}
            className="w-full sm:flex-1 sm:max-w-xs min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm disabled:opacity-50"
            list="tz-list"
          />
          <button
            onClick={() => handleSave(timezone)}
            disabled={savingTimezone}
            className="port-btn port-btn-tint min-h-[40px] px-4 py-2 rounded-lg text-sm disabled:opacity-50 whitespace-nowrap"
          >
            <Save size={14} className="inline mr-1" />
            {savingTimezone ? 'Saving...' : 'Save'}
          </button>
          {timezoneDirty && (
            <span
              className="text-xs text-port-warning"
              role="status"
              aria-label="Timezone has unsaved changes"
            >
              Unsaved changes
            </span>
          )}
          {!timezone && (
            <button
              onClick={() => handleSave(detectedTz)}
              disabled={savingTimezone}
              className="inline-flex items-center justify-center min-h-[40px] px-3 py-2 text-sm text-gray-400 hover:text-white transition-colors truncate"
              title={`Use detected: ${detectedTz}`}
            >
              <span className="truncate">Use detected: {detectedTz}</span>
            </button>
          )}
        </FormField>
        {timezoneError && (
          <p role="alert" className="mt-3 text-sm text-port-error break-words">
            {timezoneError}
          </p>
        )}
        {timezone && timezone !== detectedTz && (
          <p className="text-xs text-gray-500 mt-2 break-all">
            Browser detected: {detectedTz}
          </p>
        )}
        <datalist id="tz-list">
          {allTimezones.map(tz => (
            <option key={tz} value={tz} />
          ))}
        </datalist>
      </div>

      <div data-testid="general-location-card" className="min-w-0 bg-port-card border border-port-border rounded-xl p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold text-white mb-2">
          <MapPin size={17} className="text-port-accent shrink-0" aria-hidden="true" />
          Location
        </h3>
        <p className="text-sm text-gray-400 mb-4">
          Your home coordinates. Used by the voice assistant&apos;s weather command when you
          ask &ldquo;what&apos;s the weather?&rdquo; without naming a place. Leave both blank to use a default location.
        </p>
        <div className="flex flex-col sm:flex-row sm:items-end gap-2 sm:gap-3">
          <FormField
            label="Latitude (-90 to 90)"
            className="flex-1 sm:max-w-[13rem]"
            labelClassName="block text-xs text-gray-400 mb-1"
          >
            <input
              id="loc-lat"
              type="text"
              inputMode="decimal"
              value={lat}
              onChange={e => setLat(e.target.value)}
              disabled={savingLocation}
              placeholder="37.7749"
              className="w-full min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm disabled:opacity-50"
            />
          </FormField>
          <FormField
            label="Longitude (-180 to 180)"
            className="flex-1 sm:max-w-[13rem]"
            labelClassName="block text-xs text-gray-400 mb-1"
          >
            <input
              id="loc-lon"
              type="text"
              inputMode="decimal"
              value={lon}
              onChange={e => setLon(e.target.value)}
              disabled={savingLocation}
              placeholder="-122.4194"
              className="w-full min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm disabled:opacity-50"
            />
          </FormField>
          <button
            onClick={handleSaveLocation}
            disabled={savingLocation}
            className="port-btn port-btn-tint min-h-[40px] px-4 py-2 rounded-lg text-sm disabled:opacity-50 whitespace-nowrap"
          >
            <Save size={14} className="inline mr-1" />
            {savingLocation ? 'Saving...' : 'Save'}
          </button>
          {locationDirty && (
            <span
              className="text-xs text-port-warning"
              role="status"
              aria-label="Location has unsaved changes"
            >
              Unsaved changes
            </span>
          )}
        </div>
        {locationError && (
          <p role="alert" className="mt-3 text-sm text-port-error break-words">
            {locationError}
          </p>
        )}
      </div>
      </div>

      <InstanceAppIconCard
        value={instanceAppIcon}
        onChange={(value) => { set('instanceAppIcon', value); clearSaveError('instanceAppIcon'); }}
        onSave={handleSaveIcon}
        dirty={iconDirty}
        saving={savingIcon}
        error={saveErrorFor('instanceAppIcon')}
      />

      <div data-testid="general-theme-card" className="bg-port-card border border-port-border rounded-xl p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold text-white mb-2">
          <Palette size={17} className="text-port-accent shrink-0" aria-hidden="true" />
          Interface Theme
        </h3>
        <p className="text-sm text-gray-400 mb-4">Applies immediately and does not require a save.</p>
        <ThemePickerPanel />
      </div>

      <div data-testid="general-keyboard-card" className="bg-port-card border border-port-border rounded-xl p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold text-port-text mb-2">
          <Keyboard size={17} className="text-port-accent shrink-0" aria-hidden="true" />
          Keyboard Shortcuts
        </h3>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <div id="general-single-char-shortcuts-label" className="text-sm font-medium text-port-text">
              Single-character shortcuts
            </div>
            <p id="general-single-char-shortcuts-desc" className="text-sm text-port-text-muted mt-0.5">
              Allow single-letter, number, symbol, and Space shortcuts across views. Turn off if you use speech input or want to avoid accidental keystrokes. Applies immediately.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={singleCharShortcuts}
              aria-labelledby="general-single-char-shortcuts-label"
              aria-describedby="general-single-char-shortcuts-desc"
              onClick={toggleSingleCharShortcuts}
              className={`inline-flex items-center justify-center min-h-[44px] pointer-fine:sm:min-h-[36px] px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                singleCharShortcuts
                  ? 'bg-port-accent text-port-on-accent'
                  : 'bg-port-border text-port-text-muted'
              }`}
            >
              {singleCharShortcuts ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              onClick={openKeyboardHelp}
              className="port-btn port-btn-secondary min-h-[44px] pointer-fine:sm:min-h-[36px] px-3.5 py-1.5 rounded-lg text-sm whitespace-nowrap"
            >
              View keyboard shortcuts
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

export default GeneralTab;
