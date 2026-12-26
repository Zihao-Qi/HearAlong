export type SampleTried = { note?: boolean; words?: boolean; folded?: boolean };
export declare const SAMPLE_ID: string;
export declare const SAMPLE_NUMBERS_LINE: string;
export declare const SAMPLE_TRY_WORDS: string;
export declare const SAMPLE_TRY_NOTE: string;
export declare function sampleActions(segmentIds: string[], text: string): ('explain' | 'answer' | 'compute' | 'findSource')[];
export declare function renderTryIt(box: HTMLElement, state: SampleTried, actions: { run(step: 'note' | 'words', byKeyboard: boolean): void; fold(folded: boolean): void }): void;
