/** openvibe-sdk/space: OpenVibe.Space — static-site deploys, projects, sites, serving settings, Git source and domains. */
type Opts = { signal?: AbortSignal };
type SpaceJson = Record<string, any>;
export type SpaceRole = 'deployer' | 'maintainer' | 'owner';
export type ArchiveBody = Uint8Array | ArrayBuffer | Blob | ReadableStream | NodeJS.ReadableStream;
export interface SiteFile { path: string; data: Blob | ArrayBuffer | Uint8Array | string; type?: string }
export interface SiteConfig { headers?: Record<string, string>; redirects?: unknown[]; spa?: boolean }
export interface UploadOpts extends Opts { activate?: boolean; preview?: boolean; root?: string; onProgress?: (p: DeployProgress) => void }
/** A file for a deploy in pieces: its bytes, or its size + sha256 + a reader (Node's folder and archive sources). */
export type PieceFile = SiteFile | { path: string; size: number; sha256: string; read(start: number, end: number): Promise<Uint8Array> };
export interface DeployProgress { phase: 'hashing' | 'checking' | 'sending' | 'publishing' | 'done'; done: number; total: number; speed?: number; eta?: number | null; elapsed?: number; files?: number; sent_files?: number }
export interface PiecesOpts extends Opts { activate?: boolean; preview?: boolean; concurrency?: number; partBytes?: number; resume?: string | null; onProgress?: (p: DeployProgress) => void }
export interface DeployResult { deploy: SpaceJson; activated?: boolean; preview?: unknown; url?: string; upload_id: string | null; sent_bytes: number; sent_files: number }
export interface UploadState { id: string; state: 'open' | 'finishing' | 'done' | 'cancelled'; part_bytes: number; max_request_bytes: number; required: { sha256: string; size: number; done: boolean; parts?: number; parts_received?: number[] }[]; missing: number; missing_bytes: number; deploy_id: string | null; failure: SpaceJson | null }
export interface SpaceClient {
    projects: {
        list(opts?: Opts): Promise<SpaceJson>;
        create(fields: Record<string, unknown>, opts?: Opts): Promise<SpaceJson>;
        get(project: string, opts?: Opts): Promise<SpaceJson>;
        remove(project: string, opts?: Opts): Promise<SpaceJson>;
        quota(project: string, opts?: Opts): Promise<SpaceJson>;
        sites(project: string, opts?: Opts): Promise<SpaceJson>;
        members: {
            set(project: string, principal: string, role: SpaceRole, opts?: Opts): Promise<SpaceJson>;
            remove(project: string, principal: string, opts?: Opts): Promise<SpaceJson>;
        };
    };
    sites: {
        create(project: string, fields: Record<string, unknown>, opts?: Opts): Promise<SpaceJson>;
        get(site: string, opts?: Opts): Promise<SpaceJson>;
        remove(site: string, opts?: Opts): Promise<SpaceJson>;
        config: { get(site: string, opts?: Opts): Promise<SpaceJson>; set(site: string, config: SiteConfig, opts?: Opts): Promise<SpaceJson>; reset(site: string, opts?: Opts): Promise<SpaceJson> };
        source: { get(site: string, opts?: Opts): Promise<SpaceJson>; set(site: string, source: Record<string, unknown>, opts?: Opts): Promise<SpaceJson>; remove(site: string, opts?: Opts): Promise<SpaceJson> };
    };
    deploys: {
        list(site: string, opts?: Opts): Promise<SpaceJson>;
        get(deploy: string, opts?: Opts): Promise<SpaceJson>;
        log(deploy: string, opts?: Opts): Promise<SpaceJson>;
        uploadArchive(site: string, archive: ArchiveBody, opts?: UploadOpts & { gzip?: boolean }): Promise<{ deploy: SpaceJson; activated: boolean; preview?: unknown; url?: string }>;
        uploadFiles(site: string, files: SiteFile[], opts?: UploadOpts): Promise<{ deploy: SpaceJson; activated: boolean; preview?: unknown; url?: string }>;
        uploadSourceBuild(site: string, archive: ArchiveBody, opts: Opts & { ref: string; commit_sha: string; gzip?: boolean }): Promise<SpaceJson>;
        /** Any size: the file list, then only the files Space lacks, in pieces (each request at most 64 MiB). */
        deployFiles(site: string, files: PieceFile[], opts?: PiecesOpts): Promise<DeployResult>;
        /** Node: a folder on disk (hidden, linked and special files left out unless includeHidden). */
        deployDirectory(site: string, dir: string, opts?: PiecesOpts & { includeHidden?: boolean; onSkip?: (path: string, why: 'hidden' | 'link' | 'special') => void }): Promise<DeployResult>;
        /** Node: a tar or tar.gz archive, sent in pieces whatever its size. */
        deployArchive(site: string, archive: Uint8Array, opts?: PiecesOpts & { includeHidden?: boolean; onSkip?: (path: string, why: string) => void }): Promise<DeployResult>;
        activate(deploy: string, opts?: Opts & { expected_active?: string | null }): Promise<SpaceJson>;
        rollback(site: string, opts?: Opts & { deploy_id?: string; expected_active?: string | null }): Promise<SpaceJson>;
        remove(deploy: string, opts?: Opts): Promise<SpaceJson>;
    };
    uploads: {
        begin(site: string, files: { path: string; sha256: string; size: number }[], opts?: Opts & { activate?: boolean; preview?: boolean; part_bytes?: number }): Promise<{ upload: UploadState } | DeployResult>;
        get(upload: string, opts?: Opts): Promise<{ upload: UploadState; deploy_id?: string }>;
        putFile(upload: string, sha256: string, bytes: Uint8Array, opts?: Opts): Promise<SpaceJson>;
        putPart(upload: string, sha256: string, n: number, bytes: Uint8Array, opts?: Opts & { partSha256?: string }): Promise<SpaceJson>;
        putBatch(upload: string, items: { sha256: string; bytes: Uint8Array }[], opts?: Opts): Promise<{ received: string[]; problems: { sha256?: string; code: string }[] }>;
        finish(upload: string, opts?: Opts): Promise<SpaceJson>;
        cancel(upload: string, opts?: Opts): Promise<SpaceJson>;
    };
    domains: {
        list(site: string, opts?: Opts): Promise<SpaceJson>;
        add(site: string, fields: Record<string, unknown>, opts?: Opts): Promise<SpaceJson>;
        verify(domain: string, opts?: Opts): Promise<SpaceJson>;
        remove(domain: string, opts?: Opts): Promise<SpaceJson>;
    };
}
export function createSpaceClient(client: { json(opts: Record<string, unknown>): Promise<any> }, options?: { baseUrl?: string }): SpaceClient;
