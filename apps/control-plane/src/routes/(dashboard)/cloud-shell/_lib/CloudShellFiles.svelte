<script lang="ts">
	import { browser } from '$app/env';
	import { createQuery } from '@tanstack/svelte-query';
	import { cloudShellLimits, type ContainerDirListing, type ContainerFileEntry } from '@yoal/contracts';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import FileIcon from '@lucide/svelte/icons/file';
	import FileSymlinkIcon from '@lucide/svelte/icons/file-symlink';
	import FolderIcon from '@lucide/svelte/icons/folder';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import UploadIcon from '@lucide/svelte/icons/upload';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { toast } from '#lib/inbox/toast.js';
	import { errorText, fetchJson } from '#lib/query.js';
	import { formatBytes, formatRelative } from '../../_lib/format.js';

	/**
	 * Files in the person's cloud shell home disk (D468): browse it, download a file, upload files
	 * into the folder on show (button or drag and drop). Everything goes through the shell's
	 * console (`/cloud-shell/console/files…`); uploads are written inside the container as the
	 * shell's user, and both directions are audited.
	 */
	let { running, home = '/home/yoal' }: { running: boolean; home?: string } = $props();

	const base = '/cloud-shell/console';
	const maxMb = cloudShellLimits.uploadBytes / 1024 / 1024;

	// svelte-ignore state_referenced_locally
	let path = $state(home);
	let replace = $state(false);
	let dragging = $state(false);
	let uploading = $state<{ name: string; index: number; total: number } | null>(null);
	let picker = $state<HTMLInputElement | null>(null);

	const listing = createQuery(() => ({
		queryKey: ['cloud-shell-files', path] as const,
		queryFn: ({ signal }) =>
			fetchJson<{ listing: ContainerDirListing }>(
				`${base}/files?path=${encodeURIComponent(path)}`,
				{ signal, cache: 'no-store' }
			).then((body) => body.listing),
		enabled: browser && running,
		staleTime: 5_000,
		retry: false
	}));

	function join(dir: string, name: string): string {
		return dir === '/' ? `/${name}` : `${dir}/${name}`;
	}

	function up(): void {
		if (path === home) return;
		path = path.slice(0, path.lastIndexOf('/')) || home;
	}

	function open(entry: ContainerFileEntry): void {
		if (entry.kind === 'directory') path = join(path, entry.name);
	}

	function downloadHref(entry: ContainerFileEntry): string {
		return `${base}/files/download?path=${encodeURIComponent(join(path, entry.name))}`;
	}

	async function upload(files: FileList | File[] | null): Promise<void> {
		const list = [...(files ?? [])];
		if (list.length === 0 || uploading) return;
		const tooBig = list.filter((file) => file.size > cloudShellLimits.uploadBytes);
		if (tooBig.length > 0) {
			toast.error(
				`${tooBig.map((file) => file.name).join(', ')}: files of up to ${maxMb} MiB can be uploaded.`
			);
			return;
		}
		const target = path;
		let done = 0;
		try {
			for (const [index, file] of list.entries()) {
				uploading = { name: file.name, index: index + 1, total: list.length };
				const query = new URLSearchParams({
					path: join(target, file.name),
					overwrite: replace ? '1' : '0'
				});
				await fetchJson(`${base}/files/upload?${query.toString()}`, {
					method: 'POST',
					body: file,
					headers: { 'content-type': 'application/octet-stream' },
					fallback: `Could not upload ${file.name}`
				});
				done += 1;
			}
			toast.success(
				done === 1 ? `Uploaded ${list[0]!.name} to ${target}.` : `Uploaded ${done} files to ${target}.`
			);
		} catch (error) {
			const name = uploading?.name ?? 'the file';
			toast.error(`${name}: ${errorText(error, 'The upload failed.')}`);
		} finally {
			uploading = null;
			if (picker) picker.value = '';
			void listing.refetch();
		}
	}

	function icon(entry: ContainerFileEntry) {
		if (entry.kind === 'directory') return FolderIcon;
		if (entry.kind === 'symlink') return FileSymlinkIcon;
		return FileIcon;
	}
</script>

<Card.Root
	class="gap-3 transition-colors {dragging ? 'border-brand bg-brand/5' : ''}"
	ondragover={(event: DragEvent) => {
		if (!running || uploading || !event.dataTransfer?.types.includes('Files')) return;
		event.preventDefault();
		dragging = true;
	}}
	ondragleave={() => (dragging = false)}
	ondrop={(event: DragEvent) => {
		if (!running) return;
		event.preventDefault();
		dragging = false;
		void upload(event.dataTransfer?.files ?? null);
	}}
>
	<Card.Header>
		<Card.Title>Files</Card.Title>
		<Card.Description>
			Your home disk. Download a file, or drop files here to upload them into the folder shown (up
			to {maxMb} MiB each). Transfers are audited.
		</Card.Description>
	</Card.Header>
	<Card.Content class="space-y-3">
		{#if !running}
			<p class="text-sm text-muted-foreground">Start the shell to browse and transfer its files.</p>
		{:else}
			<div class="flex flex-wrap items-center gap-2">
				<Button
					variant="outline"
					size="icon-sm"
					disabled={path === home}
					onclick={up}
					title="Up one level"
				>
					<ArrowUpIcon />
				</Button>
				<span class="min-w-0 flex-1 truncate font-mono text-xs" title={path}>{path}</span>
				<Button variant="outline" size="icon-sm" onclick={() => listing.refetch()} title="Refresh">
					{#if listing.isFetching}<Spinner class="size-3.5" />{:else}<RotateCwIcon />{/if}
				</Button>
				<div class="flex items-center gap-2">
					<Checkbox id="cloud-shell-replace" bind:checked={replace} />
					<Label for="cloud-shell-replace" class="text-xs font-normal">Replace existing</Label>
				</div>
				<input
					bind:this={picker}
					type="file"
					multiple
					class="hidden"
					onchange={(event) => upload((event.currentTarget as HTMLInputElement).files)}
				/>
				<Button size="sm" disabled={uploading !== null} onclick={() => picker?.click()}>
					{#if uploading}<Spinner />{:else}<UploadIcon />{/if}
					Upload
				</Button>
			</div>
			{#if uploading}
				<p class="text-xs text-muted-foreground">
					Uploading {uploading.name}{uploading.total > 1
						? ` (${uploading.index} of ${uploading.total})`
						: ''}…
				</p>
			{/if}

			<div class="max-h-80 overflow-auto rounded-md border">
				{#if listing.isPending}
					<div class="space-y-2 p-3">
						{#each [0, 1, 2] as index (index)}<Skeleton class="h-5" />{/each}
					</div>
				{:else if listing.isError}
					<div class="flex items-start gap-2 p-3 text-sm">
						<TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-warning" />
						<span>{errorText(listing.error, 'The node did not answer.')}</span>
					</div>
				{:else if listing.data}
					{#if listing.data.entries.length === 0}
						<p class="p-4 text-center text-sm text-muted-foreground">
							Empty folder. Drop files here to upload them.
						</p>
					{/if}
					<ul class="divide-y">
						{#each listing.data.entries as entry (entry.name)}
							{@const Icon = icon(entry)}
							<li class="flex items-center gap-2 px-3 py-1.5 text-sm">
								<Icon
									class="size-4 shrink-0 {entry.kind === 'directory'
										? 'text-brand'
										: 'text-muted-foreground'}"
								/>
								{#if entry.kind === 'directory'}
									<button
										type="button"
										class="min-w-0 flex-1 truncate text-left font-mono text-xs hover:underline"
										onclick={() => open(entry)}>{entry.name}/</button
									>
								{:else}
									<span class="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
								{/if}
								{#if entry.kind === 'file'}
									<span class="hidden w-20 text-right text-xs text-muted-foreground sm:inline"
										>{formatBytes(entry.sizeBytes)}</span
									>
								{/if}
								<span class="hidden w-24 text-right text-xs text-muted-foreground md:inline"
									>{formatRelative(entry.modifiedAt)}</span
								>
								{#if entry.kind === 'file' || entry.kind === 'symlink'}
									<Button
										variant="ghost"
										size="icon-sm"
										href={downloadHref(entry)}
										download={entry.name}
										title="Download {entry.name}"
									>
										<DownloadIcon />
									</Button>
								{:else}
									<span class="size-8"></span>
								{/if}
							</li>
						{/each}
					</ul>
					{#if listing.data.truncated}
						<p class="p-2 text-center text-xs text-muted-foreground">
							Only the first {listing.data.entries.length} entries are shown; use the terminal for the
							rest.
						</p>
					{/if}
				{/if}
			</div>
		{/if}
	</Card.Content>
</Card.Root>
