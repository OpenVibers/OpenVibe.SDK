/** openvibe-sdk/trade: OpenVibe.Trade — instruments, observations, filings, sources, prices, insiders, funds, Congress, games, paper portfolios, and the person's watchlists and alerts. */
type Opts = { signal?: AbortSignal };
type TradeJson = Record<string, any>;
export type AlertKind = 'threshold' | 'filing_type' | 'new_document';
export type SignalKind = 'big_sale' | 'stake_sold' | 'first_sale' | 'cluster_selling' | 'own_money_buy';
export interface AlertRule {
    symbol: string; kind: AlertKind; metric?: string; operator?: 'above' | 'below'; threshold?: string | number; unit?: string;
    currency?: string | null; form_types?: string[] | string;
}
export interface TradeClient {
    instruments: {
        resolve(q: string, opts?: Opts & { kind?: string }): Promise<TradeJson>;
        list(opts?: Opts & { limit?: number; offset?: number }): Promise<TradeJson>;
        get(symbol: string, opts?: Opts): Promise<TradeJson>;
        observations(symbol: string, opts?: Opts & { metric?: string; before?: string; limit?: number }): Promise<TradeJson>;
        documents(symbol: string, opts?: Opts & { limit?: number; offset?: number }): Promise<TradeJson>;
    };
    sources(opts?: Opts): Promise<TradeJson>;
    quotes: {
        list(opts?: Opts & { kind?: 'crypto' | 'commodity' | 'equity' | 'fund' | 'index' | 'currency'; sort?: 'gainers' | 'losers'; limit?: number }): Promise<TradeJson>;
        get(symbol: string, opts?: Opts): Promise<TradeJson>;
        history(symbol: string, opts?: Opts & { range?: '1d' | '7d' | '30d' | '1y' | 'all' }): Promise<TradeJson>;
    };
    people: {
        find(q: string, opts?: Opts & { limit?: number }): Promise<TradeJson>;
        get(cik: string | number, opts?: Opts): Promise<TradeJson>;
        movers(opts?: Opts & { side?: 'sales' | 'buys'; days?: number; limit?: number }): Promise<TradeJson>;
    };
    insiders(opts?: Opts & { side?: 'sales' | 'buys' | 'all'; symbol?: string; min_usd?: number; before?: string; limit?: number }): Promise<TradeJson>;
    signals(opts?: Opts & { kind?: SignalKind | SignalKind[]; before?: string; limit?: number }): Promise<TradeJson>;
    news(opts?: Opts & { limit?: number }): Promise<TradeJson>;
    funds: {
        list(opts?: Opts): Promise<TradeJson>;
        get(cik: string | number, opts?: Opts): Promise<TradeJson>;
        holders(symbol: string, opts?: Opts): Promise<TradeJson>;
    };
    congress: {
        trades(opts?: Opts & { symbol?: string; member?: number; side?: 'P' | 'S'; chamber?: 'house' | 'senate'; sort?: 'traded' | 'filed'; limit?: number; offset?: number }): Promise<TradeJson>;
        members(opts?: Opts & { days?: number; chamber?: 'house' | 'senate' }): Promise<TradeJson>;
        member(id: number | string, opts?: Opts): Promise<TradeJson>;
        popular(opts?: Opts & { days?: number }): Promise<TradeJson>;
    };
    games: {
        list(opts?: Opts): Promise<TradeJson>;
        items(game: string, opts?: Opts & { sort?: string; q?: string; limit?: number; offset?: number }): Promise<TradeJson>;
        item(game: string, id: string, opts?: Opts & { range?: '1d' | '7d' | '30d' | '1y' }): Promise<TradeJson>;
    };
    portfolios: {
        leaderboard(opts?: Opts & { limit?: number }): Promise<TradeJson>;
        get(id: string, opts?: Opts): Promise<TradeJson>;
    };
    watchlists: {
        list(opts?: Opts): Promise<TradeJson>;
        get(id: string, opts?: Opts): Promise<TradeJson>;
        create(req: { name: string }, opts?: Opts): Promise<TradeJson>;
        rename(id: string, name: string, opts?: Opts): Promise<TradeJson>;
        add(id: string, symbol: string, opts?: Opts): Promise<TradeJson>;
        removeItem(id: string, symbol: string, opts?: Opts): Promise<TradeJson>;
        remove(id: string, opts?: Opts): Promise<TradeJson>;
    };
    alerts: {
        list(opts?: Opts): Promise<TradeJson>;
        deliveries(opts?: Opts & { limit?: number }): Promise<TradeJson>;
        create(rule: AlertRule, opts?: Opts): Promise<TradeJson>;
        remove(id: string, opts?: Opts): Promise<TradeJson>;
    };
}
export function createTradeClient(client: { json(opts: Record<string, unknown>): Promise<any> }, options?: { baseUrl?: string }): TradeClient;
