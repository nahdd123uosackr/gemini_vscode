// Vendored subset of vscode.proposed.languageModelThinkingPart.d.ts
// (proposal "languageModelThinkingPart"). Runtime availability is
// feature-detected: the class exists only when the proposal is both
// declared in package.json and allowlisted for this extension.

declare module "vscode" {
	export class LanguageModelThinkingPart {
		readonly value: string;
		readonly id?: string;
		readonly metadata?: { readonly [key: string]: unknown };
		constructor(
			value: string,
			id?: string,
			metadata?: { readonly [key: string]: unknown },
		);
	}
}
