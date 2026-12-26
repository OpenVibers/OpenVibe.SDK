/** openvibe-sdk/streaming/graph: the shared codec graph for passthrough, remux and transcode decisions (plan-streaming-core-1218). */
export type StreamPath = 'passthrough' | 'remux' | 'transcode';
export type TrackType = 'video' | 'audio' | 'data';
export type TranscodeBlockReason = 'transcode_disabled' | 'target_not_allowed' | 'no_codec_for_track';

export interface GraphPartTrack {
    type: TrackType;
    codec: string;
    /** Source track identity from streaming.part@1; distinct tracks never share an encoder. */
    track_id?: string;
    /** Which input the track arrives on for a split-input part (0-15); absent for one muxed input. */
    input?: number;
    [key: string]: unknown;
}

/** What the graph needs of a streaming.part@1 part. */
export interface GraphPart {
    container?: string | null;
    tracks: GraphPartTrack[];
}

/** What one destination needs from the part. */
export interface GraphOutput {
    id?: string | number | null;
    container?: string | null;
    /** Accepted/desired codecs; omitted means the part's own codecs are taken as they are. */
    codecs?: string[];
}

export interface GraphTranscodePolicy {
    allowed: boolean;
    targets?: string[];
}

export interface GraphTrackPlan {
    type: TrackType;
    track_id?: string;
    input?: number;
    from: string;
    to: string;
    path: 'passthrough' | 'transcode';
}

export interface GraphOutputPlan {
    id: string | number | null;
    path: StreamPath | null;
    reason?: TranscodeBlockReason;
    container: string | null;
    tracks: GraphTrackPlan[];
}

export interface GraphTranscodeNode {
    kind: 'transcode';
    type: TrackType;
    track_id?: string;
    input?: number;
    from: string;
    to: string;
    hardware: string[];
    /** 0-based output indexes fed by this one transcode node. */
    outputs: number[];
}

export interface GraphPlan {
    outputs: GraphOutputPlan[];
    nodes: GraphTranscodeNode[];
}

/** Plan the cheapest permitted path for every output of one part. Throws TypeError on malformed input. */
export function plan(part: GraphPart, outputs: GraphOutput[], options?: { transcode?: GraphTranscodePolicy }): GraphPlan;
