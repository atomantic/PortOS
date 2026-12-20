import IconPicker from '../../IconPicker';

export default function GeneralTab({ formData, setFormData }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-4">
        <div>
          <label htmlFor="edit-app-name" className="block text-sm text-gray-400 mb-1">Name</label>
          <input
            id="edit-app-name"
            type="text"
            value={formData.name}
            onChange={e => setFormData({ ...formData, name: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
            required
          />
        </div>
        <div className="w-full sm:w-32">
          <IconPicker value={formData.icon} onChange={icon => setFormData({ ...formData, icon })} />
        </div>
      </div>

      <div>
        <label htmlFor="edit-app-description" className="block text-sm text-gray-400 mb-1">Description</label>
        <textarea
          id="edit-app-description"
          rows={3}
          value={formData.description ?? ''}
          onChange={e => setFormData({ ...formData, description: e.target.value })}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
        />
      </div>

      <div>
        <label htmlFor="edit-app-repo-path" className="block text-sm text-gray-400 mb-1">Repository Path</label>
        <input
          id="edit-app-repo-path"
          type="text"
          value={formData.repoPath}
          onChange={e => setFormData({ ...formData, repoPath: e.target.value })}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
          required
        />
      </div>
    </div>
  );
}
