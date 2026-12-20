import { describe, it, expect } from 'vitest';
// Vite's ?raw, the same way readonlyClient.test.ts reads this component. Not node:fs — the web
// tsconfig carries no node types, so importing it passes tests and fails svelte-check.
import CAMERA from './components/Camera.svelte?raw';
import { completeRequest, photoForm } from './uploadRequest';

/* A photo taken with the phone turned sideways used to be stored sideways, and nothing downstream
 * could fix it: canvas captures carry no EXIF, so there is no orientation tag for a viewer to
 * honour. The shutter now turns the frame itself. These guard the parts of that which fail
 * SILENTLY — no error, no crash, just crooked photos nobody notices until an event is over. */
describe('capture rotation', () => {
	it('only accepts extra keys the queue item actually has', () => {
		// The bug this was written for. enqueue() spreads `extra` straight onto the queue item, so a
		// key that is not also a QueueItem field type-checks at the call site, is stored under a name
		// nothing reads, and is dropped. `rotation` vs `captureRotation` did exactly that: it
		// compiled, it built, it uploaded — and the rotation never left the phone.
		const extra = CAMERA.match(/extra\?: \{([^}]*)\}/)?.[1];
		const item = CAMERA.match(/interface QueueItem \{([^}]*)\}/)?.[1];
		expect(extra).toBeTruthy();
		expect(item).toBeTruthy();
		const keys = [...extra!.matchAll(/(\w+)\?:/g)].map((m) => m[1]);
		expect(keys).toContain('captureRotation');
		for (const k of keys) expect(item).toMatch(new RegExp(`\\b${k}\\?:`));
	});

	it('turns the picture WITH the phone, not against it', () => {
		// glyphRotation() is expressed as the counter-rotation the HUD glyphs need, so the image takes
		// its negation. Losing the minus sign does not break anything visibly at the shutter — it just
		// lands every corrected photo a half-turn out.
		expect(CAMERA).toMatch(/const rot = -glyphRotation\(\);/);
	});

	it('swaps the canvas axes on a quarter turn', () => {
		// A no-op while every offered shape is square, which is precisely why it would go unnoticed
		// until the first non-square aspect cropped to a box of the wrong proportions.
		expect(CAMERA).toMatch(/canvas\.width = Math\.round\(turned \? sh : sw\)/);
		expect(CAMERA).toMatch(/canvas\.height = Math\.round\(turned \? sw : sh\)/);
	});

	it('mirrors the selfie in FRAME space — written after the turn, applied before it', () => {
		// This assertion has been written both ways round and been wrong once each way, so it is now
		// anchored to an experiment rather than to an argument.
		//
		// Three captures, one phone, one turn (rot = -90): the rear photo (rotate, no mirror) and the
		// clip (server display matrix, no mirror) both came out upright, and the front-camera photo
		// (rotate + mirror) came out 180 degrees out. Two of the three share the rotation and omit
		// the mirror and are correct, so the sign of `rot` is not the variable — the mirror's space
		// is. Output-space mirroring is what produced the half turn.
		//
		// Canvas applies transforms in the reverse of source order, so "written after" means "applied
		// before". The two orders differ by exactly R(2t) — 180 degrees at a quarter turn — which is
		// why getting it wrong is never subtly wrong.
		const rotateAt = CAMERA.indexOf('if (rot !== 0) ctx.rotate(');
		const mirrorAt = CAMERA.indexOf("if (facing === 'user') ctx.scale(-1, 1);");
		expect(rotateAt).toBeGreaterThan(-1);
		expect(mirrorAt).toBeGreaterThan(rotateAt);
	});

	it('swaps the canvas axes on a QUARTER turn only', () => {
		// A half turn keeps width and height; only a quarter exchanges them. `rot !== 0` was true for
		// 180 as well, which is unreachable while glyphRotation() returns 0 or ±90 but is wrong the
		// moment anything else can turn the frame.
		expect(CAMERA).toMatch(/const turned = rot === 90 \|\| rot === -90;/);
	});

	it('reports the turn on both upload paths', () => {
		// Two paths exist — single-shot POST and the chunked one for big files — and a clip or a photo
		// on a poor connection takes the second. Fixing only the first would correct small uploads and
		// quietly leave large ones crooked.
		// Both are built by uploadRequest.ts, for the camera and its Background Sync worker alike.
		const shot = { id: 'capture-0001', sessionToken: 't', ext: 'jpg', mediaType: 'photo' as const, captureRotation: 90 };
		expect(photoForm(shot, new Blob(['x'])).get('captureRotation')).toBe('90');
		expect(JSON.parse(completeRequest(shot, 'up-0001', 2).body).captureRotation).toBe(90);
	});

	it('re-asks for tilt on a restored session, and only when nothing is known', () => {
		// iOS grants DeviceOrientation only from a user gesture, and the Join tap is where it is asked.
		// A remembered guest never taps Join, so their tilt stayed dead — which now costs the rotation
		// itself, not just the upright glyphs. Guarded on tiltKnown() so a phone already reporting is
		// never prompted.
		expect(CAMERA).toMatch(/tiltAsked \|\| tiltKnown\(\)/);
		expect(CAMERA).toMatch(/on:pointerdown=\{ensureTilt\}/);
	});
});
