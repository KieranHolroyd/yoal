// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- env.d.ts is a global script (the `Yoal` namespace), not a module, so it cannot be imported (D334).
/// <reference path="./env.d.ts" />
/**
 * Compile-time link between the binding contract and the declared `env` types (D334). `bun run
 * check` fails here when a kind is added to (or removed from) `functionBindingTypes` in
 * packages/contracts without the matching entry in `Yoal.BindingTypes`.
 */
import type { FunctionBinding, FunctionBindingType } from '../../contracts/src/function.ts';

type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const bindingTypesMatchContract: Exactly<Yoal.BindingType, FunctionBindingType> = true;

/** Every manifest binding is a valid `Yoal.BindingDeclaration`, so `EnvFrom` accepts a manifest. */
export const manifestBindingsAreDeclarations: FunctionBinding extends Yoal.BindingDeclaration ? true : false = true;

// `EnvFrom` maps names to types and leaves `cache` out of `env`.
type Sample = Yoal.EnvFrom<
	[
		{ name: 'GREETING'; type: 'text' },
		{ name: 'CACHE'; type: 'kv' },
		{ name: 'DB'; type: 'd1' },
		{ name: 'EDGE'; type: 'cache' },
		{ name: 'AI'; type: 'ai' },
	]
>;
export const envFromMapsNames: Exactly<keyof Sample, 'GREETING' | 'CACHE' | 'DB' | 'AI'> = true;
export const envFromMapsTypes: Exactly<Sample['DB'], Yoal.D1Database> = true;
