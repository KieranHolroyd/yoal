import { apparmorPodmanArgs, CONTAINER_USERNS, networkUnitName, podmanArg, UNIT_HEADER } from './units.ts';

/**
 * The spam filter beside `yoal-mail` (docs/EMAIL.md §6.2, D539): the official rspamd image, run by
 * the helper like any managed service (D61). The verbs take no input: image, config, port and
 * limits are all fixed here.
 *
 * It parses mail from strangers, so it gets its own user namespace and network, a read-only root,
 * no capabilities and no volume. Nothing it writes has to survive a restart.
 *
 * `yoal-mail` reaches it over a unix socket below `/run/yoal`, which only Yoal's own users can
 * enter. A loopback port would be open to every app on the node, and one could take the port while
 * rspamd restarts and be handed the mail.
 */

export const MAIL_FILTER_NAME = 'yoal-mail-filter';
export const MAIL_FILTER_UNIT = `${MAIL_FILTER_NAME}.service`;
export const MAIL_FILTER_QUADLET = `${MAIL_FILTER_NAME}.container`;
export const MAIL_FILTER_NETWORK = MAIL_FILTER_NAME;
/** Host directory of the scan socket. `packages/mail` expects `scan.sock` in it. */
export const MAIL_FILTER_SOCKET_DIR = '/run/yoal/mail-filter';
/** Multi-arch index (linux/amd64 + linux/arm64), resolved 2026-12-31. */
export const MAIL_FILTER_IMAGE =
	'docker.io/rspamd/rspamd:4.3.5@sha256:e860e7176acffd29966931fa01d8c11d312dd3cb48d55258f1795b1bda279e1b';

/** Files for rspamd's `override.d`, which win over everything the image ships. */
export const MAIL_FILTER_CONFIG: Readonly<Record<string, string>> = Object.freeze({
	// One scanner is plenty for one mail node. The File/Shm request headers would let a caller name
	// a path to read instead of sending a message.
	'worker-normal.inc': 'bind_socket = "/run/rspamd/scan.sock mode=0666";\ncount = 1;\nallow_file_and_shm_inputs = false;\n',
	// The web interface and its API stay inside the container; the worker also watches the blocklists.
	'worker-controller.inc': 'bind_socket = "127.0.0.1:11334";\nallow_file_and_shm_inputs = false;\n',
	// The milter proxy is for Postfix and Sendmail.
	'worker-proxy.inc': 'enabled = false;\n',
	// rspamd's own limits, stated so that an image update can't move them. Greylisting needs Redis to
	// remember who already tried. Mirrors `EMAIL_SPAM_SCORES` in `@yoal/contracts`.
	'actions.conf': 'reject = 15;\nadd_header = 6;\ngreylist = null;\n',
	// Fuzzy checks send hashes of each message and attachment to rspamd.com.
	'fuzzy_check.conf': 'enabled = false;\n',
	// The info level writes senders, recipients and message ids of all mail to the journal.
	'logging.inc': 'level = "warning";\n',
});

export function renderMailFilterUnit(options: { configDir: string; socketDir: string; apparmorProfile?: string | null }): string {
	const apparmor = apparmorPodmanArgs(options.apparmorProfile);
	const lines = [
		'[Unit]',
		'Description=Yoal spam filter (rspamd)',
		'After=network-online.target',
		'Wants=network-online.target',
		'StartLimitIntervalSec=600',
		'StartLimitBurst=10',
		'',
		'[Container]',
		`ContainerName=${MAIL_FILTER_NAME}`,
		`Image=${MAIL_FILTER_IMAGE}`,
		`UserNS=${CONTAINER_USERNS}`,
		`Network=${networkUnitName(MAIL_FILTER_NETWORK)}`,
		`Volume=${options.configDir}:/etc/rspamd/override.d:ro,Z`,
		// `U`: an `auto` user namespace may get other ids on every start.
		`Volume=${options.socketDir}:/run/rspamd:rw,Z,U`,
		// Downloaded lists and compiled patterns, a few MB, fetched again after a restart.
		'Tmpfs=/var/lib/rspamd:rw,size=64m,mode=1777',
		'Tmpfs=/tmp:rw,size=64m,mode=1777',
		'DropCapability=all',
		'NoNewPrivileges=true',
		'ReadOnly=true',
		// yoal-mail watches it; the image's own check would start a shell every 30 seconds.
		'HealthCmd=none',
		podmanArg('stop-timeout', '10'),
		...(apparmor ? [apparmor] : []),
		'',
		'[Service]',
		'Restart=on-failure',
		'RestartSec=15',
		// The first start pulls the image (about 95 MB).
		'TimeoutStartSec=600',
		'TimeoutStopSec=30',
		'MemoryMax=384M',
		'CPUQuota=100%',
		'',
		// No [Install] section: the mail node's agent starts it, as it does yoal-mail.
	];
	return `${UNIT_HEADER}${lines.join('\n')}`;
}
