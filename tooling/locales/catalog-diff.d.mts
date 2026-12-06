// Types for the parts of catalog-diff.mjs that translate.ts uses; the module itself stays plain JavaScript.
export interface CatalogSignature {
	tokens: Map<string, Set<string>>;
	plurals: Map<string, Set<string>>;
	selects: Set<string>;
}

export declare function signature(text: string): CatalogSignature;

export declare function mismatch(source: string, translation: string): string;
