import useProviderCatalog from '../../hooks/useProviderCatalog';
import { WORLD_ROLES, roleProblem } from '../../lib/worldBuilder.js';
import RoleProblem from './RoleProblem';

/** Names the roles that need another provider, before any run is started. */
export default function WorldRoleNotice({ project }) {
  const catalog = useProviderCatalog(true);
  const blocked = WORLD_ROLES.filter((role) => roleProblem(role.id, project.roles?.[role.id]?.providerId, catalog));
  if (blocked.length === 0) return null;
  return (
    <div className="mb-3">
      <RoleProblem projectId={project.id} reason={`These roles need another provider: ${blocked.map((role) => role.label).join(', ')}.`} />
    </div>
  );
}
