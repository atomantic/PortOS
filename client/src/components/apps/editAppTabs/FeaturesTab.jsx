import { Link } from '../../../lib/router/index.js';
import Banner from '../../ui/Banner';
import ListLoadError from '../../ui/ListLoadError';
import { APP_FEATURES, isAppFeatureEnabled } from '../constants';

const DATADOG_PATH = '/devtools/datadog';

export default function FeaturesTab({
  app,
  formData,
  setFormData,
  instanceFeatures,
  instanceFeaturesError,
  datadogInstances,
  handleGuardedLink,
}) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-white">App features</h2>
        <p className="text-sm text-gray-400 mt-1">
          Each app inherits the install-wide setting from Settings &gt; Features unless you choose an override here.
        </p>
      </div>

      {APP_FEATURES.map(feature => {
        const override = formData.featureOverrides?.[feature.id] ?? null;
        const globalFeature = instanceFeatures?.find(item => item?.id === feature.id);
        const globalStatus = instanceFeaturesError
          ? 'unavailable'
          : instanceFeatures === null
            ? 'loading'
            : globalFeature?.enabled === false ? 'off' : 'on';
        const effectiveEnabled = isAppFeatureEnabled(
          { ...app, featureOverrides: formData.featureOverrides },
          feature.id,
          globalFeature?.enabled,
        );

        return (
          <div key={feature.id} className="bg-port-card border border-port-border rounded-lg p-3 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-start gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-white">{feature.label}</h3>
                <p className="text-sm text-gray-400 mt-1">{feature.description}</p>
                <p className={`text-xs mt-2 ${effectiveEnabled ? 'text-port-success' : 'text-gray-500'}`}>
                  {override === null
                    ? `Inherited from global settings (currently ${globalStatus})`
                    : `${feature.label} is ${effectiveEnabled ? 'enabled' : 'disabled'} for this app`}
                </p>
              </div>
              <div className="sm:w-52">
                <label htmlFor={`edit-app-feature-${feature.id}`} className="block text-xs text-gray-400 mb-1">{feature.label} availability</label>
                <select
                  id={`edit-app-feature-${feature.id}`}
                  value={override === true ? 'enabled' : override === false ? 'disabled' : 'inherit'}
                  onChange={e => setFormData(prev => ({
                    ...prev,
                    featureOverrides: {
                      ...prev.featureOverrides,
                      [feature.id]: e.target.value === 'inherit' ? null : e.target.value === 'enabled',
                    },
                  }))}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
                >
                  <option value="inherit">Use global setting</option>
                  <option value="enabled">Enabled for this app</option>
                  <option value="disabled">Disabled for this app</option>
                </select>
              </div>
            </div>

            {feature.id === 'datadog' && (
              <div className="border-t border-port-border/60 pt-3 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-white">DataDog monitoring</h3>
                  <p className="text-xs text-gray-500 mt-1">Configure the monitoring connection separately from the DataDog tab visibility above.</p>
                </div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.datadogEnabled}
                    onChange={e => setFormData(prev => ({ ...prev, datadogEnabled: e.target.checked }))}
                    className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                  />
                  <span className="text-sm text-white">Enable DataDog Monitoring</span>
                </label>

                {formData.datadogEnabled && (
                  <>
                    {datadogInstances.state === 'error' ? (
                      <ListLoadError what="DataDog instances" error={datadogInstances.error} onRetry={datadogInstances.retry} />
                    ) : datadogInstances.state === 'loading' ? (
                      <p className="text-sm text-gray-500">Loading DataDog instances…</p>
                    ) : datadogInstances.items.length === 0 ? (
                      <Banner tone="warning" size="md">
                        No DataDog instances configured. <Link to={DATADOG_PATH} onClick={handleGuardedLink(DATADOG_PATH)} className="underline hover:text-white">Configure DataDog</Link> first.
                      </Banner>
                    ) : (
                      <>
                        <div>
                          <label htmlFor="edit-app-datadog-instance" className="block text-sm text-gray-400 mb-1">DataDog Instance</label>
                          <select
                            id="edit-app-datadog-instance"
                            value={formData.datadogInstanceId}
                            onChange={e => setFormData(prev => ({ ...prev, datadogInstanceId: e.target.value }))}
                            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
                          >
                            <option value="">Select instance...</option>
                            {datadogInstances.items.map(inst => (
                              <option key={inst.id} value={inst.id}>{inst.name} ({inst.site})</option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label htmlFor="edit-app-datadog-service" className="block text-sm text-gray-400 mb-1">Service Name</label>
                          <input
                            id="edit-app-datadog-service"
                            type="text"
                            value={formData.datadogServiceName}
                            onChange={e => setFormData(prev => ({ ...prev, datadogServiceName: e.target.value }))}
                            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
                            placeholder="e.g., my-app-service"
                          />
                          <p className="text-xs text-gray-500 mt-1">The &quot;service&quot; tag your app reports to DataDog RUM/APM (not the Application ID)</p>
                        </div>

                        <div>
                          <label htmlFor="edit-app-datadog-env" className="block text-sm text-gray-400 mb-1">Environment</label>
                          <input
                            id="edit-app-datadog-env"
                            type="text"
                            value={formData.datadogEnvironment}
                            onChange={e => setFormData(prev => ({ ...prev, datadogEnvironment: e.target.value }))}
                            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
                            placeholder="e.g., production"
                          />
                          <p className="text-xs text-gray-500 mt-1">The &quot;env&quot; tag (e.g., production, qa, staging)</p>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
