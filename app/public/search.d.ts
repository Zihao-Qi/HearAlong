// Types of search.js for the server (the browser loads the .js directly).
export type Mark = [from: number, to: number, word: string];
export interface Part { text: string; hit?: true }
export interface SearchLine { text: string; startMs: number; endMs: number; speaker?: string | null }
export function wordsOf(query: string): string[];
export function enough(words: string[]): boolean;
export function marksOf(text: string, words: string[]): Mark[];
export function hasAll(text: string, words: string[]): boolean;
export function neededWords(lines: SearchLine[], words: string[], title: string): string[];
export function findPlaces<T extends SearchLine>(lines: T[], words: string[], title?: string): T[][];
export function cut(text: string, marks: (Mark | [number, number])[]): Part[];
export function around(text: string, words: string[], room: number, from?: number, to?: number): Part[];
