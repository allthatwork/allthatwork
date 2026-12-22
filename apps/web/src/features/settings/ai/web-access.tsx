import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Badge } from "@reactive-resume/ui/components/badge";
import { Button } from "@reactive-resume/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@reactive-resume/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Input } from "@reactive-resume/ui/components/input";
import { Label } from "@reactive-resume/ui/components/label";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { searxngBaseUrl } from "@reactive-resume/utils/link";
import { cn } from "@reactive-resume/utils/style";
import { SettingsSection, TextAction } from "../section";
import { AiLimitsForm } from "./ai-limits";
import { secretInputProps } from "./provider-fields";
import { IconTile, List, ListRow } from "@/components/calm/list-row";
import { useConfirm } from "@/hooks/use-confirm";
import { getOrpcErrorMessage } from "@/libs/error-message";
import { orpc } from "@/libs/orpc/client";

/** Each search service's name, as it spells it. */
export const SEARCH_SERVICES = { firecrawl: "Firecrawl", tavily: "Tavily", exa: "Exa", searxng: "SearXNG" } as const;
const searxngName = SEARCH_SERVICES.searxng;
const PROVIDER_SITES = { firecrawl: "firecrawl.dev", tavily: "tavily.com", exa: "exa.ai" } as const;
const SEARXNG_GUIDE = "https://docs.searxng.org/admin/settings/settings_search.html";
type Provider = keyof typeof SEARCH_SERVICES;

const addressRefused = () =>
	t`Enter a public https address. A SearXNG on your own network can only be set by the server administrator.`;

function testFailureMessage(error: string | undefined, searxng: boolean) {
	if (searxng && error === "auth")
		return t`SearXNG refused the search. Add json to search.formats in its settings, or check the access token.`;
	if (searxng && error === "unsafe-url") return addressRefused();
	if (error === "auth") return t`The service rejected the API key. Check the key and save it again.`;
	if (error === "quota")
		return t`The service's quota is used up. Check your plan with the service, or try again later.`;
	if (error === "timeout") return t`The service didn't respond in time. Try again.`;
	if (error === "rate-limit") return t`Too many requests. Try again later.`;
	return t`The service is unavailable or doesn't support this. Try again later.`;
}

export function webSearchFailure(error: unknown) {
	if (!(error instanceof ORPCError)) return undefined;
	if (error.code === "SEARCH_AUTH") return "auth";
	if (error.code === "SEARCH_QUOTA") return "quota";
	if (error.code === "RATE_LIMIT_EXCEEDED") return "rate-limit";
	if (error.code === "SEARCH_UNAVAILABLE" || error.code === "SEARCH_FAILED") return "unavailable";
	return undefined;
}

export function WebAccessSection() {
	const confirm = useConfirm();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState(false);
	const { data: status, error, isLoading, refetch } = useQuery(orpc.webAccess.status.queryOptions());
	const refresh = () => {
		setEditing(false);
		test.reset();
		void queryClient.invalidateQueries({ queryKey: orpc.webAccess.status.key() });
	};
	const remove = useMutation(orpc.webAccess.delete.mutationOptions({ onSuccess: refresh }));
	const test = useMutation(
		orpc.webAccess.test.mutationOptions({
			onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.webAccess.status.key() }),
		}),
	);
	const testResult = test.data ?? status?.testResult;
	const pending = remove.isPending || test.isPending;
	const failure = error || remove.error || test.error;
	const searxngHost = status?.provider === "searxng" && status.apiUrl ? new URL(status.apiUrl).host : null;
	// The service that reads pages too; SearXNG only searches.
	const connectedProvider = status?.provider && status.provider !== "searxng" ? SEARCH_SERVICES[status.provider] : null;
	const needsAttention = Boolean(
		testResult && (!testResult.search.success || (connectedProvider && !testResult.read.success)),
	);
	// Older servers leave `searxng` and `builtInSearch` out.
	const serverSearch = status?.searxng === true;
	const builtInSearch = status?.builtInSearch === true;
	const tile = (icon: "link" | "magnifying-glass") => (
		<IconTile className="bg-raised shadow-[inset_0_0_0_1px_var(--line)]">
			<Icon name={icon} />
		</IconTile>
	);
	const removeConnection = async () => {
		if (
			await confirm(t`Remove the web connection?`, {
				description: searxngHost
					? t`You'll need to enter the address again to reconnect. The built-in reader remains active.`
					: t`You'll need to enter the key again to reconnect. The built-in reader remains active.`,
				confirmText: t`Remove connection`,
				cancelText: t`Keep connection`,
				variant: "danger",
			})
		)
			remove.mutate();
	};

	const results = testResult && (
		<span className="flex flex-col gap-0.5 pt-1">
			<span role="status" className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]/[18px] text-ink-2">
				{[
					{ result: testResult.search, label: testResult.search.success ? t`Search works` : t`Search failed` },
					// Without a connection that reads, only the built-in reader does, and the test doesn't cover it.
					...(connectedProvider
						? [{ result: testResult.read, label: testResult.read.success ? t`Reading works` : t`Reading failed` }]
						: []),
				].map(({ result, label }) => (
					<span key={label} className={cn("flex items-center gap-1.5", !result.success && "text-danger-text")}>
						<Icon
							name={result.success ? "check-circle" : "warning-circle"}
							size={16}
							className={cn(result.success && "text-accent-text")}
						/>
						{label}
					</span>
				))}
			</span>
			{[testResult.search, ...(connectedProvider ? [testResult.read] : [])]
				.filter((result) => !result.success)
				.slice(0, 1)
				.map((result) => (
					<span key="reason" className="text-[13px]/[18px] text-warn-text">
						{testFailureMessage(result.error, result === testResult.search && (serverSearch || searxngHost !== null))}
						{connectedProvider && !testResult.read.success && <> {t`The built-in reader remains active.`}</>}
					</span>
				))}
			{serverSearch && (
				<span className="text-xs text-ink-3">
					{connectedProvider ? (
						<Trans>Search was tested with your server's search, and reading with {connectedProvider}.</Trans>
					) : (
						<Trans>Search was tested with your server's search. Links are read with the built-in reader.</Trans>
					)}
				</span>
			)}
		</span>
	);

	return (
		<SettingsSection title={<Trans>Web access</Trans>}>
			{(status?.configured || serverSearch) && (
				<p className="pb-1.5 text-[13px]/[18px] text-ink-3">
					<Trans>Reads the job links you save, and searches for {ASSISTANT_NAME} and Find roles.</Trans>
				</p>
			)}
			{failure && (
				<p
					role="alert"
					className="mb-2 flex items-start gap-2 rounded-lg bg-danger-soft px-3 py-2.5 text-[13px] leading-5 text-danger-text"
				>
					<Icon name="warning-circle" size={18} className="mt-0.5 shrink-0" />
					{getOrpcErrorMessage(failure, { fallback: t`Couldn't load or save web access settings. Try again.` })}
				</p>
			)}
			<List>
				<ListRow
					leading={tile("link")}
					title={<Trans>Built-in reader</Trans>}
					subtitle={
						connectedProvider ? (
							<Trans>Used when {connectedProvider} can't read a page · no account needed</Trans>
						) : (
							<Trans>Reads the job links you save</Trans>
						)
					}
					trailing={
						<Badge variant="accent">
							<Icon name="check" />
							<Trans>Active</Trans>
						</Badge>
					}
				/>
				{builtInSearch && (
					<ListRow
						leading={tile("magnifying-glass")}
						title={<Trans>Built-in search</Trans>}
						subtitle={<Trans>Searches through DuckDuckGo · no account needed</Trans>}
						trailing={
							<Badge variant="accent">
								<Icon name="check" />
								<Trans>Active</Trans>
							</Badge>
						}
					/>
				)}
				{isLoading ? (
					<ListRow
						leading={tile("magnifying-glass")}
						title={<Trans>Search provider</Trans>}
						subtitle={
							<span role="status" className="flex items-center gap-2">
								<Spinner decorative className="size-3" />
								<Trans>Loading connection…</Trans>
							</span>
						}
					/>
				) : !status ? (
					<ListRow
						leading={tile("magnifying-glass")}
						title={<Trans>Search provider</Trans>}
						trailing={
							<TextAction onClick={() => void refetch()}>
								<Trans>Try again</Trans>
							</TextAction>
						}
					/>
				) : status.configured || serverSearch ? (
					<div data-slot="list-row" className="flex min-h-(--row) items-start gap-x-3.5 py-2.5 max-sm:flex-wrap">
						{tile("magnifying-glass")}
						<span className="flex min-w-0 flex-1 flex-col gap-px pt-px">
							<span className="text-[15px]/[22px] font-medium text-ink">
								{serverSearch ? (
									<Trans>Search · your server</Trans>
								) : searxngHost ? (
									<Trans>Search · {searxngName}</Trans>
								) : (
									<Trans>Search and reading · {connectedProvider}</Trans>
								)}
							</span>
							<span className="text-[13px]/[18px] text-ink-3">
								{test.isPending ? (
									searxngHost && !serverSearch ? (
										<Trans>Testing search with {searxngName}…</Trans>
									) : !serverSearch ? (
										<Trans>Testing search and reading with {connectedProvider}…</Trans>
									) : connectedProvider ? (
										<Trans>Testing your server's search, and reading with {connectedProvider}…</Trans>
									) : (
										<Trans>Testing your server's search…</Trans>
									)
								) : status.managed ? (
									<Trans>Provided by your server: {connectedProvider}. Ask your administrator about changes.</Trans>
								) : connectedProvider ? (
									test.isSuccess ? (
										<Trans>Key stored encrypted · tested just now</Trans>
									) : (
										<Trans>Key stored encrypted</Trans>
									)
								) : searxngHost && serverSearch ? (
									<Trans>Your server provides search, so your SearXNG at {searxngHost} isn't used</Trans>
								) : searxngHost ? (
									searxngHost
								) : (
									<Trans>Your server provides search · connect a service to read pages the reader can't</Trans>
								)}
							</span>
							<span className="text-xs text-ink-3">
								{serverSearch && connectedProvider ? (
									<Trans>
										Searches with your server's search and reads pages with {connectedProvider}, whichever AI provider
										you use.
									</Trans>
								) : serverSearch ? (
									<Trans>
										Searches with your server's search and reads links with the built-in reader, whichever AI provider
										you use.
									</Trans>
								) : searxngHost ? (
									<Trans>
										Searches with your {searxngName} and reads links with the built-in reader, whichever AI provider you
										use.
									</Trans>
								) : (
									connectedProvider && (
										<Trans>Searches and reads pages with {connectedProvider}, whichever AI provider you use.</Trans>
									)
								)}
							</span>
							{!test.isPending && results}
						</span>
						<span className="flex h-10 shrink-0 items-center gap-1 max-sm:w-full max-sm:justify-end">
							{needsAttention && (
								<Badge variant="warn" className="me-2.5">
									<Trans>Needs attention</Trans>
								</Badge>
							)}
							{status.managed && (
								<Badge variant="outline" className="me-2.5">
									<Trans>Managed by server</Trans>
								</Badge>
							)}
							<Button size="sm" variant="ghost" disabled={pending} onClick={() => test.mutate()}>
								<Trans>Test</Trans>
							</Button>
							{status.canSave && !status.managed && (
								<Button size="sm" variant="ghost" disabled={pending} onClick={() => setEditing(true)}>
									{status.configured ? <Trans>Change</Trans> : <Trans>Set up</Trans>}
								</Button>
							)}
							{status.canSave && status.configured && !status.managed && (
								<DropdownMenu>
									<DropdownMenuTrigger
										render={
											<Button
												size="icon-sm"
												variant="ghost"
												aria-label={t`More: Remove connection`}
												disabled={pending}
											/>
										}
									>
										<Icon name="dots-three" size={16} />
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem variant="destructive" onClick={() => void removeConnection()}>
											<Icon name="trash" />
											<Trans>Remove connection…</Trans>
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</span>
					</div>
				) : (
					<ListRow
						leading={tile("magnifying-glass")}
						title={<Trans>Search provider</Trans>}
						subtitle={
							status.canSave ? (
								builtInSearch ? (
									<Trans>Not connected · gives more reliable search and reads pages the reader can't</Trans>
								) : (
									<Trans>Not connected · finds roles and reads pages the reader can't</Trans>
								)
							) : (
								<Trans>
									Ask your server administrator to enable credential encryption or configure a shared web connection.
								</Trans>
							)
						}
						trailing={
							status.canSave && (
								<TextAction onClick={() => setEditing(true)}>
									<Trans>Set up</Trans>
								</TextAction>
							)
						}
					/>
				)}
			</List>

			<div className="pt-2">
				<AiLimitsForm
					groups={[
						{
							legend: <Trans>Time limits</Trans>,
							description: (
								<Trans>
									Raise them when pages are slow to load or your search service needs longer. A web call includes the
									fallback to the built-in reader.
								</Trans>
							),
							limits: [
								{
									name: "webCallTimeoutSeconds",
									label: <Trans>One web search or page read</Trans>,
									unit: t`seconds`,
								},
								{
									name: "discoveryTimeoutSeconds",
									label: <Trans>One scheduled discovery run</Trans>,
									unit: t`seconds`,
								},
								{
									name: "boardFetchTimeoutSeconds",
									label: <Trans>Reading one job board</Trans>,
									unit: t`seconds`,
								},
							],
						},
						{
							legend: <Trans>Sizes</Trans>,
							limits: [
								{ name: "webPageChars", label: <Trans>Text kept from one page</Trans>, unit: t`characters` },
								{ name: "webSearchResults", label: <Trans>Results from one search</Trans>, unit: t`results` },
							],
						},
					]}
				/>
			</div>
			<ConnectSearchDialog
				open={editing}
				saved={{ provider: status?.provider ?? "tavily", apiUrl: status?.apiUrl ?? "" }}
				onOpenChange={setEditing}
				onSaved={refresh}
			/>
		</SettingsSection>
	);
}

type ConnectSearchFormProps = {
	/** The connection the form starts from; the saved key is never part of it. */
	saved: { provider: Provider; apiUrl: string };
	onCancel: () => void;
	onSaved: () => void;
};

type ConnectSearchDialogProps = Omit<ConnectSearchFormProps, "onCancel"> & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
};

/** One service covers search and reading, except SearXNG, which only searches. Saving doesn't test; the row's Test follows. */
function ConnectSearchDialog({ open, onOpenChange, ...form }: ConnectSearchDialogProps) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent closeLabel={t`Close`}>
				{/* Mounted with the dialog, so every opening starts from what is saved. */}
				<ConnectSearchForm {...form} onCancel={() => onOpenChange(false)} />
			</DialogContent>
		</Dialog>
	);
}

function ConnectSearchForm({ saved, onCancel, onSaved }: ConnectSearchFormProps) {
	const id = useId();
	const [provider, setProvider] = useState(saved.provider);
	const [apiKey, setApiKey] = useState("");
	const [apiUrl, setApiUrl] = useState(saved.apiUrl);
	const [urlTouched, setUrlTouched] = useState(false);
	const save = useMutation(orpc.webAccess.save.mutationOptions({ onSuccess: onSaved }));
	const address = apiUrl.trim();
	const token = apiKey.trim();
	// Compared as the server saves it, since that decides whether the saved token still goes with it.
	const sameAddress = URL.canParse(address) && searxngBaseUrl(new URL(address)) === saved.apiUrl;
	const newAddress = saved.apiUrl !== "" && !sameAddress;
	const ready = provider === "searxng" ? address : token;
	// The server decides whether the address is public; only the scheme is clear before saving.
	const refused = save.error instanceof ORPCError && save.error.code === "BAD_REQUEST";
	const urlError = refused || (urlTouched && address !== "" && !/^https:\/\//i.test(address));
	const submit = () => {
		if (save.isPending || !ready) return;
		if (provider === "searxng") save.mutate({ provider, apiUrl: address, ...(token ? { apiKey: token } : {}) });
		else save.mutate({ provider, apiKey });
	};

	return (
		<>
			<DialogHeader className="gap-1.5">
				<DialogTitle>
					<Trans>Connect a search service</Trans>
				</DialogTitle>
				<DialogDescription>
					{provider === "searxng" ? (
						<Trans>Lets Applications and {ASSISTANT_NAME} search the web. The built-in reader reads the pages.</Trans>
					) : (
						<Trans>
							Lets Applications and {ASSISTANT_NAME} search the web, and reads pages the built-in reader can't.
						</Trans>
					)}
				</DialogDescription>
			</DialogHeader>
			<form
				noValidate
				className="grid gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<div className="grid gap-1.5">
					<span id={`${id}-provider`} className="text-[13px]/[18px] font-medium text-ink-2">
						<Trans>Service</Trans>
					</span>
					<SegmentedControl
						aria-labelledby={`${id}-provider`}
						value={provider}
						disabled={save.isPending}
						className="flex min-h-10 w-full"
						onValueChange={(value) => {
							setProvider(value as Provider);
							setApiKey("");
							save.reset();
						}}
					>
						{Object.entries(SEARCH_SERVICES).map(([value, label]) => (
							<SegmentedControlItem key={value} value={value} className="touch-target relative flex-1">
								{label}
							</SegmentedControlItem>
						))}
					</SegmentedControl>
				</div>
				{provider === "searxng" ? (
					<>
						<div className="grid gap-1.5">
							<span className="flex items-baseline justify-between gap-3">
								<Label htmlFor={`${id}-url`}>
									<Trans>Base URL (required)</Trans>
								</Label>
								<FieldLink href={SEARXNG_GUIDE}>
									<Trans>Setup guide</Trans>
								</FieldLink>
							</span>
							<Input
								{...secretInputProps}
								maxLength={2_000}
								id={`${id}-url`}
								type="url"
								value={apiUrl}
								placeholder="https://search.example.com"
								required
								autoFocus
								disabled={save.isPending}
								aria-invalid={urlError || undefined}
								aria-describedby={`${urlError ? `${id}-url-error ` : ""}${id}-url-help`}
								onBlur={() => setUrlTouched(true)}
								onChange={(event) => {
									setApiUrl(event.target.value);
									setApiKey("");
									save.reset();
								}}
							/>
							{urlError && (
								<p id={`${id}-url-error`} role="alert" className="text-xs text-danger-text">
									{addressRefused()}
								</p>
							)}
							<p id={`${id}-url-help`} className="text-xs leading-5 text-ink-3">
								<Trans>Your instance must allow JSON: add json to search.formats in its settings.</Trans>
							</p>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor={`${id}-key`}>
								<Trans>Access token (optional)</Trans>
							</Label>
							<Input
								{...secretInputProps}
								maxLength={2_000}
								id={`${id}-key`}
								type="password"
								value={apiKey}
								placeholder={sameAddress ? t`Leave empty to keep a saved token` : undefined}
								disabled={save.isPending}
								aria-describedby={newAddress ? `${id}-key-hint` : undefined}
								onChange={(event) => setApiKey(event.target.value)}
							/>
							{newAddress && (
								<p id={`${id}-key-hint`} className="text-xs leading-5 text-ink-3">
									<Trans>A saved token isn't sent to a new base URL. Enter it again if this server needs one.</Trans>
								</p>
							)}
						</div>
					</>
				) : (
					<div className="grid gap-1.5">
						<span className="flex items-baseline justify-between gap-3">
							<Label htmlFor={`${id}-key`}>
								<Trans>API key</Trans>
							</Label>
							<FieldLink href={`https://${PROVIDER_SITES[provider]}`}>
								<Trans>Get a key at {PROVIDER_SITES[provider]}</Trans>
							</FieldLink>
						</span>
						<Input
							{...secretInputProps}
							maxLength={2_000}
							id={`${id}-key`}
							type="password"
							value={apiKey}
							placeholder={t`Paste your key`}
							required
							autoFocus
							disabled={save.isPending}
							onChange={(event) => setApiKey(event.target.value)}
						/>
						<p className="text-xs leading-5 text-ink-3">
							<Trans>Stored encrypted and used only for your requests. The service may charge.</Trans>
						</p>
					</div>
				)}
				{save.error && !(refused && provider === "searxng") && (
					<p role="alert" className="text-sm text-danger-text">
						{getOrpcErrorMessage(save.error, { fallback: t`Couldn't save the connection. Try again.` })}
					</p>
				)}
				<DialogFooter>
					<Button type="button" variant="ghost" disabled={save.isPending} onClick={onCancel}>
						<Trans>Cancel</Trans>
					</Button>
					<Button type="submit" disabled={save.isPending || !ready} loading={save.isPending}>
						<Trans>Save connection</Trans>
					</Button>
				</DialogFooter>
			</form>
		</>
	);
}

type FieldLinkProps = { href: string; children: ReactNode };

/** The link at the end of a field's label row. */
function FieldLink({ href, children }: FieldLinkProps) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className="text-[13px]/[18px] font-medium text-accent-text hover:underline"
		>
			{children}
		</a>
	);
}

/** Search setup returns to the calling task with its draft intact. */
export function SetUpWebAccess() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button type="button" size="sm" variant="secondary" onClick={() => setOpen(true)}>
				<Trans>Set up web access</Trans>
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent closeLabel={t`Close`} className="max-h-[85svh] overflow-y-auto">
					<DialogHeader className="gap-1.5">
						<DialogTitle>
							<Trans>Web access</Trans>
						</DialogTitle>
					</DialogHeader>
					<WebAccessSection />
				</DialogContent>
			</Dialog>
		</>
	);
}

/** Failed saved credentials stay visible where search is used, with repair and manual fallbacks. */
type WebAccessAttentionProps = { failure?: string | undefined; operation?: "search" | "read" };

export function WebAccessAttention({ failure, operation = "search" }: WebAccessAttentionProps = {}) {
	const { data: status } = useQuery(orpc.webAccess.status.queryOptions());
	// SearXNG only searches, so its connection has no reading that can fail.
	const reads = status?.provider !== "searxng";
	const failed =
		status?.testResult && (!status.testResult.search.success || (reads && !status.testResult.read.success));
	if (!failure && !failed) return null;
	const serverSearch = operation === "search" && failure && status?.searxng;
	const builtInSearch = operation === "search" && failure && status?.builtInSearch;
	const managedSearch = status?.managed || serverSearch;
	const searxng = Boolean(serverSearch) || (operation === "search" && !reads);
	const service = searxng
		? searxngName
		: builtInSearch
			? "DuckDuckGo"
			: status?.provider && reads
				? SEARCH_SERVICES[status.provider]
				: operation === "read" && t`Built-in reader`;
	return (
		<div
			role={failure ? "alert" : "status"}
			className="grid justify-items-start gap-2 rounded-lg bg-warn-soft p-3 text-xs text-warn-text"
		>
			<span>
				{service} ·{" "}
				{testFailureMessage(failure ?? status?.testResult?.search.error ?? status?.testResult?.read.error, searxng)}
				{builtInSearch && failure === "rate-limit" && <> {t`A search service gives more reliable results.`}</>}
			</span>
			<span>
				<Trans>Paste the posting text or a public link to continue. The built-in reader remains available.</Trans>
			</span>
			{managedSearch ? (
				<span>
					<Trans>
						Ask your server administrator to fix web access. You can still paste a posting or read a public link.
					</Trans>
				</span>
			) : (
				<SetUpWebAccess />
			)}
		</div>
	);
}
