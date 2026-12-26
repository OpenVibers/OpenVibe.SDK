export type StreamingLatencyClass = 'realtime' | 'low' | 'standard';

export interface StreamingIngestCapability {
    kind: string;
    codecs?: string[];
    url?: string;
    enabled?: boolean;
}

export interface StreamingEgressCapability {
    tech: string;
    codecs?: string[];
    latency_class?: StreamingLatencyClass;
    enabled?: boolean;
}

export interface StreamingCapabilities {
    service: string;
    ingest: StreamingIngestCapability[];
    egress: StreamingEgressCapability[];
    transcode?: {
        allowed?: boolean;
        targets?: string[];
    };
}

export interface StreamingCapabilitiesClient {
    /** Read one service's ingest/egress/transcode capabilities; the answer is validated against the contract. */
    capabilities(service?: string, opts?: { signal?: AbortSignal }): Promise<StreamingCapabilities>;
}
