"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

global.__EMBY_CRX_DISABLE_AUTO_START__ = true;
const {
	EmbyCrxHome,
	findLibrarySection,
	isHomeRouteValue,
	mergeConfig,
	sectionContainsLibraries,
} = require("../content/main.js");

function createSection(items, cardTypes) {
	const container = { items: items || [] };
	const cards = (cardTypes || []).map((type) => ({ dataset: { type } }));
	return {
		querySelectorAll(selector) {
			if (selector === ".itemsContainer") return [container];
			if (selector === ".card") return cards;
			return [];
		},
	};
}

test("recognizes both Emby hash variants for the home route", () => {
	assert.equal(isHomeRouteValue("#!/home", "/web/index.html"), true);
	assert.equal(isHomeRouteValue("#/home?serverId=1", "/web/index.html"), true);
	assert.equal(isHomeRouteValue("#!/item?id=1", "/web/index.html"), false);
});

test("finds the media-library section by CollectionFolder items instead of its position", () => {
	const latest = createSection([{ Type: "Movie" }]);
	const libraries = createSection([{ Type: "CollectionFolder" }]);
	const home = {
		querySelectorAll() {
			return [latest, libraries];
		},
	};
	assert.equal(findLibrarySection(home), libraries);
});

test("supports a rendered card fallback when container items are not exposed", () => {
	const section = createSection([], ["CollectionFolder"]);
	assert.equal(sectionContainsLibraries(section), true);
});

test("finds the first populated row inside the Emby 4.9.5 verticalSections wrapper", () => {
	const hidden = {
		classList: { contains: (name) => name === "hide" },
		querySelector: () => ({ dataset: { id: "hidden" } }),
		querySelectorAll: () => [],
	};
	const libraries = {
		classList: { contains: () => false },
		querySelector: (selector) => selector === ".itemsContainer .card[data-id]"
			? { dataset: { id: "3" } }
			: null,
		querySelectorAll: () => [],
	};
	const home = {
		querySelectorAll(selector) {
			if (selector.startsWith(":scope > .verticalSections")) return [hidden, libraries];
			return [];
		},
	};

	assert.equal(findLibrarySection(home), libraries);
});

test("does not treat the first arbitrary section as a library section", () => {
	const home = {
		querySelectorAll() {
			return [createSection([{ Type: "Movie" }]), createSection([{ Type: "Series" }])];
		},
	};
	assert.equal(findLibrarySection(home), null);
});

test("normalizes unsafe numeric configuration values", () => {
	const config = mergeConfig({
		bannerItemCount: 999,
		rotationIntervalMs: 1,
		initializationTimeoutMs: 1,
		maxImageWidth: 99999,
	});
	assert.equal(config.bannerItemCount, 30);
	assert.equal(config.rotationIntervalMs, 3000);
	assert.equal(config.initializationTimeoutMs, 5000);
	assert.equal(config.maxImageWidth, 6000);
});

function mockGlobal(t, name, value) {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	t.after(() => {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else delete globalThis[name];
	});
}

test("mounts the banner before the library row when the API has no serverVersion method", async (t) => {
	const parent = { insertBefore: t.mock.fn() };
	const library = Object.assign(createSection([{ Type: "CollectionFolder" }]), {
		classList: { add: t.mock.fn() },
		isConnected: true,
		parentNode: parent,
	});
	const home = { isConnected: true, querySelectorAll: () => [library] };
	const banner = { parentElement: null };
	const slides = [{ id: "movie" }];
	mockGlobal(t, "ApiClient", { getItems: async () => ({ Items: [] }) });
	mockGlobal(t, "document", { body: { classList: { add: t.mock.fn() } } });
	const controller = new EmbyCrxHome({ moveLibrarySectionOnDesktop: false });
	t.mock.method(controller, "loadSlides", async () => slides);
	t.mock.method(controller, "buildBanner", () => banner);
	t.mock.method(controller, "showLoading", () => {});
	t.mock.method(controller, "activateSlide", () => {});
	t.mock.method(controller, "startRotation", () => {});

	await controller.mount(home, controller.mountToken);

	assert.deepEqual(parent.insertBefore.mock.calls.map((call) => call.arguments), [[banner, library]]);
	assert.equal(library.parentNode, parent);
});

test("positions desktop library cards without reparenting and restores the row styles", (t) => {
	const margin = new Map([["margin-top", { value: "12px", priority: "important" }]]);
	const style = {
		getPropertyValue: (key) => margin.get(key)?.value ?? "",
		getPropertyPriority: (key) => margin.get(key)?.priority ?? "",
		setProperty: (key, value, priority = "") => margin.set(key, { value, priority }),
		removeProperty: (key) => margin.delete(key),
	};
	const overlay = { appendChild: t.mock.fn(), style: { removeProperty: t.mock.fn() } };
	const parent = { removeChild: t.mock.fn() };
	const row = { parentNode: parent, style, getBoundingClientRect: () => ({ height: 100 }) };
	mockGlobal(t, "getComputedStyle", (node) => node === overlay ? { paddingBottom: "16px" } : { rowGap: "8px" });
	mockGlobal(t, "addEventListener", t.mock.fn());
	mockGlobal(t, "removeEventListener", t.mock.fn());
	const controller = new EmbyCrxHome();
	t.mock.method(controller, "isMobile", () => false);
	controller.librarySection = row;
	controller.banner = { querySelector: () => overlay };

	controller.moveLibrarySectionIntoBanner();

	assert.equal(row.parentNode, parent);
	assert.equal(parent.removeChild.mock.callCount(), 0);
	assert.equal(overlay.appendChild.mock.callCount(), 0);
	assert.equal(style.getPropertyValue("margin-top"), "-124px");
	assert.equal(overlay.style.paddingBottom, "116px");

	controller.libraryPlacement.cleanup();
	assert.deepEqual([...margin], [["margin-top", { value: "12px", priority: "important" }]]);
	assert.equal(globalThis.removeEventListener.mock.callCount(), 1);
});

test("only builds slides from items that actually have backdrop artwork", async () => {
	const controller = new EmbyCrxHome({ bannerItemCount: 3 });
	const details = {
		withoutBackdrop: { Id: "withoutBackdrop", Name: "No image", BackdropImageTags: [] },
		withBackdrop: { Id: "withBackdrop", Name: "Backdrop", BackdropImageTags: ["tag"] },
		withLegacyTag: { Id: "withLegacyTag", Name: "Legacy", ImageTags: { Backdrop: "tag" } },
	};
	const apiClient = {
		getCurrentUserId: () => "user",
		getItems: async () => ({
			Items: Object.keys(details).map((Id) => ({ Id })),
		}),
		getItem: async (_userId, itemId) => details[itemId],
		getImageUrl: (itemId, options) => `${itemId}/${options.type}`,
	};

	const slides = await controller.loadSlides(apiClient);
	assert.deepEqual(slides.map((slide) => slide.id), ["withBackdrop", "withLegacyTag"]);
});
