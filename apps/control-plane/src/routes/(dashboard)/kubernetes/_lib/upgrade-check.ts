import type { KubernetesUpgradeCheck } from '@yoal/contracts';

/**
 * The upgrade dialog's text from a pre-upgrade scan (D471): what the target minor removes, which
 * objects still use it, and what could not be checked. Kept to a few sentences.
 */
export function upgradeCheckText(check: KubernetesUpgradeCheck | null, limit = 8): string {
	const base =
		'Servers upgrade first, then agents, one at a time; each is drained and rolled back if its API does not come ready. A snapshot is taken first. Downgrades are refused.';
	if (!check) return `${base} Yoal could not check the cluster for removed APIs: check your manifests first.`;
	const parts: string[] = [];
	if (check.offending.length > 0) {
		const shown = check.offending
			.slice(0, limit)
			.map(
				(row) =>
					`${row.kind} ${row.namespace ? `${row.namespace}/` : ''}${row.name} (${row.apiVersion}${row.replacement ? ` → ${row.replacement}` : ', removed'})`
			);
		const more = check.offending.length > limit ? `, and ${check.offending.length - limit} more` : '';
		parts.push(
			`${check.offending.length} object${check.offending.length === 1 ? ' still uses' : 's still use'} APIs that ${check.to} removes: ${shown.join('; ')}${more}. Re-apply them with the new API version before upgrading.`
		);
	} else if (check.checked && check.removedApis.length > 0)
		parts.push(`No object uses an API that ${check.to} removes.`);
	if (check.deprecatedInUse.length > 0)
		parts.push(`Clients recently called deprecated APIs: ${check.deprecatedInUse.slice(0, 6).join(', ')}.`);
	parts.push(...check.notes);
	return `${parts.join(' ')} ${base}`.trim();
}
