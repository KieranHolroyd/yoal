/**
 * APIs each Kubernetes minor stops serving (D471), from the upstream deprecation guide
 * (kubernetes.io/docs/reference/using-api/deprecation-guide). Only persisted kinds are listed:
 * review APIs (TokenReview and the like) store nothing to find. A minor with no entry removed
 * nothing that Yoal checks; extend the table when the registry adds a minor whose guide lists
 * removals.
 */
export interface RemovedApi {
	/** The minor that no longer serves it, e.g. "1.25". */
	removedIn: string;
	apiVersion: string;
	kind: string;
	/** The apiVersion to move manifests to; null when the kind itself is gone. */
	replacement: string | null;
}

const rows = (removedIn: string, apiVersion: string, kinds: string[], replacement: string | null): RemovedApi[] =>
	kinds.map((kind) => ({ removedIn, apiVersion, kind, replacement }));

export const REMOVED_KUBERNETES_APIS: readonly RemovedApi[] = [
	...rows('1.16', 'extensions/v1beta1', ['Deployment', 'DaemonSet', 'ReplicaSet'], 'apps/v1'),
	...rows('1.16', 'apps/v1beta1', ['Deployment', 'StatefulSet'], 'apps/v1'),
	...rows('1.16', 'apps/v1beta2', ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet'], 'apps/v1'),
	...rows('1.16', 'extensions/v1beta1', ['NetworkPolicy'], 'networking.k8s.io/v1'),
	...rows('1.22', 'admissionregistration.k8s.io/v1beta1', ['MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration'], 'admissionregistration.k8s.io/v1'),
	...rows('1.22', 'apiextensions.k8s.io/v1beta1', ['CustomResourceDefinition'], 'apiextensions.k8s.io/v1'),
	...rows('1.22', 'apiregistration.k8s.io/v1beta1', ['APIService'], 'apiregistration.k8s.io/v1'),
	...rows('1.22', 'certificates.k8s.io/v1beta1', ['CertificateSigningRequest'], 'certificates.k8s.io/v1'),
	...rows('1.22', 'coordination.k8s.io/v1beta1', ['Lease'], 'coordination.k8s.io/v1'),
	...rows('1.22', 'extensions/v1beta1', ['Ingress'], 'networking.k8s.io/v1'),
	...rows('1.22', 'networking.k8s.io/v1beta1', ['Ingress', 'IngressClass'], 'networking.k8s.io/v1'),
	...rows('1.22', 'rbac.authorization.k8s.io/v1beta1', ['ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding'], 'rbac.authorization.k8s.io/v1'),
	...rows('1.22', 'scheduling.k8s.io/v1beta1', ['PriorityClass'], 'scheduling.k8s.io/v1'),
	...rows('1.22', 'storage.k8s.io/v1beta1', ['CSIDriver', 'CSINode', 'StorageClass', 'VolumeAttachment'], 'storage.k8s.io/v1'),
	...rows('1.25', 'batch/v1beta1', ['CronJob'], 'batch/v1'),
	...rows('1.25', 'discovery.k8s.io/v1beta1', ['EndpointSlice'], 'discovery.k8s.io/v1'),
	...rows('1.25', 'events.k8s.io/v1beta1', ['Event'], 'events.k8s.io/v1'),
	...rows('1.25', 'autoscaling/v2beta1', ['HorizontalPodAutoscaler'], 'autoscaling/v2'),
	...rows('1.25', 'policy/v1beta1', ['PodDisruptionBudget'], 'policy/v1'),
	...rows('1.25', 'policy/v1beta1', ['PodSecurityPolicy'], null),
	...rows('1.25', 'node.k8s.io/v1beta1', ['RuntimeClass'], 'node.k8s.io/v1'),
	...rows('1.26', 'flowcontrol.apiserver.k8s.io/v1beta1', ['FlowSchema', 'PriorityLevelConfiguration'], 'flowcontrol.apiserver.k8s.io/v1'),
	...rows('1.26', 'autoscaling/v2beta2', ['HorizontalPodAutoscaler'], 'autoscaling/v2'),
	...rows('1.27', 'storage.k8s.io/v1beta1', ['CSIStorageCapacity'], 'storage.k8s.io/v1'),
	...rows('1.29', 'flowcontrol.apiserver.k8s.io/v1beta2', ['FlowSchema', 'PriorityLevelConfiguration'], 'flowcontrol.apiserver.k8s.io/v1'),
	...rows('1.32', 'flowcontrol.apiserver.k8s.io/v1beta3', ['FlowSchema', 'PriorityLevelConfiguration'], 'flowcontrol.apiserver.k8s.io/v1'),
];

function minorNumber(minor: string): number {
	const [major, rest] = minor.split('.');
	return Number(major) * 1000 + Number(rest);
}

/** The APIs removed after `fromMinor` up to and including `toMinor`. */
export function removedApisBetween(fromMinor: string, toMinor: string, table: readonly RemovedApi[] = REMOVED_KUBERNETES_APIS): RemovedApi[] {
	const from = minorNumber(fromMinor);
	const to = minorNumber(toMinor);
	return table.filter((row) => {
		const at = minorNumber(row.removedIn);
		return at > from && at <= to;
	});
}
