(function (global) {
	"use strict";

	const DEFAULT_CONFIG = Object.freeze({
		enabled: true,
		bannerItemCount: 10,
		rotationIntervalMs: 8000,
		initializationTimeoutMs: 30000,
		moveLibrarySectionOnDesktop: true,
		showOverview: true,
		detailButtonText: "MORE",
		visibleLibraryIds: [],
		bannerLibraryIds: [],
		includeItemTypes: "Movie,Series",
		sortBy: "ProductionYear,PremiereDate,SortName",
		sortOrder: "Descending",
		maxImageWidth: 3000,
	});

	function normalizeIdList(value) {
		const values = Array.isArray(value)
			? value
			: typeof value === "string"
				? value.split(",")
				: [];
		return Array.from(new Set(values
			.map((item) => String(item == null ? "" : item).trim())
			.filter(Boolean)));
	}

	function mergeConfig(input) {
		const config = Object.assign({}, DEFAULT_CONFIG, input || {});
		config.bannerItemCount = Math.min(30, Math.max(1, Number(config.bannerItemCount) || DEFAULT_CONFIG.bannerItemCount));
		config.rotationIntervalMs = Math.max(3000, Number(config.rotationIntervalMs) || DEFAULT_CONFIG.rotationIntervalMs);
		config.initializationTimeoutMs = Math.max(5000, Number(config.initializationTimeoutMs) || DEFAULT_CONFIG.initializationTimeoutMs);
		config.maxImageWidth = Math.min(6000, Math.max(640, Number(config.maxImageWidth) || DEFAULT_CONFIG.maxImageWidth));
		config.visibleLibraryIds = normalizeIdList(config.visibleLibraryIds);
		config.bannerLibraryIds = normalizeIdList(config.bannerLibraryIds);
		return config;
	}

	function isHomeRouteValue(hash, pathname) {
		const route = String(hash || "");
		const path = String(pathname || "");
		return /^(?:#!|#)\/home(?:[/?]|$)/i.test(route) || /\/home(?:\/|\.html)?$/i.test(path);
	}

	function getContainerItems(container) {
		if (!container) return [];
		if (Array.isArray(container.items)) return container.items;
		if (Array.isArray(container.Items)) return container.Items;
		return [];
	}

	function getLibraryCardId(card) {
		if (!card) return "";
		const item = card.item || card._item;
		const value = card.dataset && card.dataset.id
			|| typeof card.getAttribute === "function" && card.getAttribute("data-id")
			|| item && item.Id;
		return value == null ? "" : String(value);
	}

	function sectionContainsLibraries(section) {
		if (!section || typeof section.querySelectorAll !== "function") return false;

		const containers = section.querySelectorAll(".itemsContainer");
		for (const container of containers) {
			if (getContainerItems(container).some((item) => item && item.Type === "CollectionFolder")) {
				return true;
			}
		}

		const cards = section.querySelectorAll(".card");
		for (const card of cards) {
			const item = card.item || card._item;
			const type = (item && item.Type) || (card.dataset && (card.dataset.type || card.dataset.itemtype));
			if (type === "CollectionFolder") return true;
		}

		return false;
	}

	function findLibrarySection(homeContainer) {
		if (!homeContainer || typeof homeContainer.querySelectorAll !== "function") return null;
		const directSections = Array.from(
			homeContainer.querySelectorAll(":scope > .verticalSection, :scope > .horizontalSection")
		);
		const wrappedSections = Array.from(
			homeContainer.querySelectorAll(
				":scope > .verticalSections > .verticalSection, :scope > .verticalSections > .horizontalSection"
			)
		);
		const sections = Array.from(new Set(directSections.concat(wrappedSections)));
		const semanticMatch = sections.find(sectionContainsLibraries);
		if (semanticMatch) return semanticMatch;

		// Emby 4.9.5 wraps the home rows in .verticalSections and no longer exposes
		// CollectionFolder objects on the rendered cards. The user-view row is still
		// the first visible populated row in that wrapper.
		if (wrappedSections.length) {
			return wrappedSections.find((section) => {
				if (section.classList && section.classList.contains("hide")) return false;
				return typeof section.querySelector === "function"
					&& Boolean(section.querySelector(".itemsContainer .card[data-id]"));
			}) || null;
		}

		return null;
	}


	function normalizeItemMediaStreams(item) {
		if (!item || typeof item !== "object") return item;
		const sources = item.MediaSources;
		if (!Array.isArray(sources)) return item;
		for (const source of sources) {
			if (source && !Array.isArray(source.MediaStreams)) source.MediaStreams = [];
		}
		return item;
	}

	function patchApiClient(apiClient) {
		if (!apiClient || apiClient.__embyCrxMediaStreamsPatched) return apiClient;
		const originalGetItem = typeof apiClient.getItem === "function" ? apiClient.getItem.bind(apiClient) : null;
		if (originalGetItem) {
			apiClient.getItem = function () {
				return Promise.resolve(originalGetItem.apply(apiClient, arguments)).then(normalizeItemMediaStreams);
			};
		}
		apiClient.__embyCrxMediaStreamsPatched = true;
		return apiClient;
	}

	function sleep(ms) {
		return new Promise((resolve) => global.setTimeout(resolve, ms));
	}

	function waitFor(check, timeoutMs, intervalMs) {
		const startedAt = Date.now();
		return new Promise((resolve, reject) => {
			const attempt = () => {
				let result;
				try {
					result = check();
				} catch (error) {
					// Home is still swapping views on back-navigation; retry instead of failing the page.
					if (Date.now() - startedAt >= timeoutMs) {
						reject(error);
						return;
					}
					global.setTimeout(attempt, intervalMs);
					return;
				}
				if (result) {
					resolve(result);
					return;
				}
				if (Date.now() - startedAt >= timeoutMs) {
					reject(new Error("Timed out while waiting for the Emby home screen."));
					return;
				}
				global.setTimeout(attempt, intervalMs);
			};
			attempt();
		});
	}

	class EmbyCrxHome {
		constructor(config) {
			this.config = mergeConfig(config);
			this.started = false;
			this.mounting = false;
			this.mountToken = 0;
			this.pollTimer = null;
			this.rotationTimer = null;
			this.banner = null;
			this.loading = null;
			this.homeContainer = null;
			this.librarySection = null;
			this.libraryPlacement = null;
			this.apiClient = null;
			this.activeIndex = 0;
			this.reconcileTimer = null;
			this.onRouteChanged = this.scheduleReconcile.bind(this);
		}

		scheduleReconcile() {
			global.clearTimeout(this.reconcileTimer);
			this.reconcileTimer = global.setTimeout(() => {
				this.reconcileTimer = null;
				this.reconcile();
			}, 250);
		}

		start() {
			if (this.started || !this.config.enabled) return;
			this.started = true;
			global.addEventListener("hashchange", this.onRouteChanged);
			global.addEventListener("popstate", this.onRouteChanged);
			this.pollTimer = global.setInterval(() => this.reconcile(), 500);
			this.reconcile();
		}

		stop() {
			if (!this.started) return;
			this.started = false;
			global.removeEventListener("hashchange", this.onRouteChanged);
			global.removeEventListener("popstate", this.onRouteChanged);
			global.clearInterval(this.pollTimer);
			this.pollTimer = null;
			global.clearTimeout(this.reconcileTimer);
			this.reconcileTimer = null;
			this.unmount();
		}

		isHomeRoute() {
			return isHomeRouteValue(global.location && global.location.hash, global.location && global.location.pathname);
		}

		getActiveHomeContainer() {
			const candidates = Array.from(document.querySelectorAll(".homeSectionsContainer"));
			return candidates.find((element) => !element.closest(".hide") && element.isConnected) || null;
		}

		async reconcile() {
			if (!this.started) return;
			if (!this.isHomeRoute()) {
				if (this.banner || this.mounting) this.unmount();
				return;
			}

			const homeContainer = this.getActiveHomeContainer();
			if (!homeContainer) return;
			if (this.banner && this.homeContainer === homeContainer && this.banner.isConnected) return;
			if (this.mounting) return;

			this.mounting = true;
			const token = ++this.mountToken;
			try {
				await this.mount(homeContainer, token);
			} catch (error) {
				if (token === this.mountToken) {
					console.error("[Emby Crx] Home banner initialization failed:", error);
					this.unmount();
				}
			} finally {
				if (token === this.mountToken) this.mounting = false;
			}
		}

		async mount(homeContainer, token) {
			const apiClient = patchApiClient(await waitFor(
				() => global.ApiClient && typeof global.ApiClient.getItems === "function" ? global.ApiClient : null,
				this.config.initializationTimeoutMs,
				100
			));
			const serverVersion = typeof apiClient.serverVersion === "function" ? apiClient.serverVersion() : "";
			if (serverVersion && !/^4\.9\./.test(serverVersion)) {
				console.warn(`[Emby Crx] This adapter was tested with Emby 4.9.5.0; detected ${serverVersion}.`);
			}

			const librarySection = await waitFor(
				() => findLibrarySection(homeContainer),
				this.config.initializationTimeoutMs,
				100
			);

			if (token !== this.mountToken || !homeContainer.isConnected || !librarySection.isConnected) return;

			this.showLoading(apiClient);
			const slides = await this.loadSlides(apiClient);
			if (!Array.isArray(slides) || !slides.length) {
				console.warn("[Emby Crx] No Movie or Series items with backdrop artwork were found.");
				this.hideLoading();
				return;
			}
			if (token !== this.mountToken || !homeContainer.isConnected) return;

			this.homeContainer = homeContainer;
			this.apiClient = apiClient;
			this.librarySection = librarySection;
			this.librarySection.classList.add("misty-library-section");
			this.applyLibraryCardFilter();
			this.banner = this.buildBanner(slides);
			const parentNode = librarySection.parentNode;
			if (!parentNode || typeof parentNode.insertBefore !== "function") {
				this.hideLoading();
				return;
			}
			parentNode.insertBefore(this.banner, librarySection);
			this.heroOffsetElements = [];
			for (let node = this.banner.parentElement; node && node !== document.body; node = node.parentElement) {
				if (node.classList.contains("padded-top-page")) {
					node.classList.add("misty-home-hero-offset");
					this.heroOffsetElements.push(node);
				}
				if (node.classList.contains("view")) break;
			}
			document.body.classList.add("misty-home-hero-active");

			this.moveLibrarySectionIntoBanner();
			this.activateSlide(0);
			this.animateLibraryCards();
			this.startRotation(slides.length);
			this.hideLoading();
		}

		async loadSlides(apiClient) {
			const query = {
				ImageTypes: "Backdrop",
				EnableImageTypes: "Logo,Backdrop",
				IncludeItemTypes: this.config.includeItemTypes,
				SortBy: this.config.sortBy,
				Recursive: true,
				ImageTypeLimit: 1,
				Limit: this.config.bannerItemCount,
				Fields: "ProductionYear,Overview",
				SortOrder: this.config.sortOrder,
				EnableUserData: false,
				EnableTotalRecordCount: false,
			};
			const userId = apiClient.getCurrentUserId();
			const libraryIds = Array.isArray(this.config.bannerLibraryIds) ? this.config.bannerLibraryIds : [];
			const responses = await Promise.all((libraryIds.length ? libraryIds : [null]).map(async (libraryId) => {
				const libraryQuery = libraryId ? Object.assign({}, query, { ParentId: libraryId }) : query;
				try {
					return await apiClient.getItems(userId, libraryQuery);
				} catch (error) {
					console.warn("[Emby Crx] Failed to load banner items for library:", libraryId || "all", error);
					return { Items: [] };
				}
			}));
			const groups = responses.map((response) => response && Array.isArray(response.Items) ? response.Items : []);
			const items = [];
			const seenItemIds = new Set();
			for (let itemIndex = 0; items.length < this.config.bannerItemCount; itemIndex++) {
				let foundItem = false;
				for (const group of groups) {
					const item = group[itemIndex];
					if (!item) continue;
					foundItem = true;
					const itemId = item.Id == null ? "" : String(item.Id);
					if (!itemId || seenItemIds.has(itemId)) continue;
					seenItemIds.add(itemId);
					items.push(item);
					if (items.length >= this.config.bannerItemCount) break;
				}
				if (!foundItem) break;
			}
			const details = await Promise.all(items.map(async (item) => {
				try {
					return await apiClient.getItem(userId, item.Id);
				} catch (error) {
					console.warn("[Emby Crx] Failed to load item details:", item.Id, error);
					return null;
				}
			}));

			return details
				.filter((item) => item && item.Id && (
					Array.isArray(item.BackdropImageTags) && item.BackdropImageTags.length > 0 ||
					item.ImageTags && item.ImageTags.Backdrop
				))
				.map((item) => ({
					id: item.Id,
					name: item.Name || "",
					overview: item.Overview || "",
					backdropUrl: apiClient.getImageUrl(item.Id, {
						type: "Backdrop",
						maxWidth: this.config.maxImageWidth,
					}),
					logoUrl: item.ImageTags && item.ImageTags.Logo ? apiClient.getImageUrl(item.Id, {
						type: "Logo",
						maxWidth: this.config.maxImageWidth,
					}) : null,
				}));
		}

		buildBanner(slides) {
			const banner = document.createElement("section");
			banner.className = "misty-banner";
			banner.dataset.embyCrx = "4.9";

			const body = document.createElement("div");
			body.className = "misty-banner-body";
			const library = document.createElement("div");
			library.className = "misty-banner-library";
			const logos = document.createElement("div");
			logos.className = "misty-banner-logos";
			library.appendChild(logos);

			for (const slide of slides) {
				const item = document.createElement("article");
				item.className = "misty-banner-item";
				item.dataset.itemId = slide.id;

				const cover = document.createElement("img");
				cover.className = "misty-banner-cover";
				cover.src = slide.backdropUrl;
				cover.alt = "";
				cover.draggable = false;
				cover.loading = "eager";
				cover.decoding = "async";
				cover.addEventListener("error", () => item.classList.add("misty-banner-image-error"), { once: true });

				const info = document.createElement("div");
				info.className = "misty-banner-info padded-left padded-right";
				const title = document.createElement("h1");
				title.textContent = slide.name;
				info.appendChild(title);

				if (this.config.showOverview && slide.overview) {
					const overviewWrap = document.createElement("div");
					const overview = document.createElement("p");
					overview.textContent = slide.overview;
					overviewWrap.appendChild(overview);
					info.appendChild(overviewWrap);
				}

				const buttonWrap = document.createElement("div");
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = this.config.detailButtonText;
				button.addEventListener("click", () => this.showItem(slide.id));
				buttonWrap.appendChild(button);
				info.appendChild(buttonWrap);

				item.appendChild(cover);
				item.appendChild(info);
				body.appendChild(item);

				if (slide.logoUrl) {
					const logo = document.createElement("img");
					logo.className = "misty-banner-logo";
					logo.dataset.itemId = slide.id;
					logo.src = slide.logoUrl;
					logo.alt = slide.name;
					logo.draggable = false;
					logo.loading = "lazy";
					logo.decoding = "async";
					logos.appendChild(logo);
				}
			}

			banner.appendChild(body);
			banner.appendChild(library);
			return banner;
		}

		async showItem(itemId) {
			try {
				const apiClient = this.apiClient;
				if (!apiClient || typeof apiClient.getCurrentUserId !== "function" || typeof apiClient.getItem !== "function") {
					throw new Error("Emby API client is not ready.");
				}
				const item = await apiClient.getItem(apiClient.getCurrentUserId(), itemId);
				if (!item || !item.Id) throw new Error("Emby item could not be loaded.");

				let router = global.appRouter;
				if (!router && global.Emby && typeof global.Emby.importModule === "function") {
					router = await global.Emby.importModule("./modules/approuter.js");
				}
				if (!router && typeof global.require === "function") {
					const imported = await global.require(["appRouter"]);
					router = imported && (imported.default || imported[0] && (imported[0].default || imported[0]) || imported);
				}
				if (!router || typeof router.showItem !== "function") throw new Error("Emby appRouter is unavailable.");
				// Passing an item object avoids Emby 4.10's string-ID route, which
				// can re-read a transient currentApiClient during a view change.
				router.showItem(item);
			} catch (error) {
				console.error("[Emby Crx] Unable to open item:", itemId, error);
			}
		}

		moveLibrarySectionIntoBanner() {
			if (!this.config.moveLibrarySectionOnDesktop || this.isMobile() || !this.librarySection || !this.banner) return;
			// Keep the live custom elements attached to their original controller.
			// Match the old flex-end overlay using the actual row height and padding,
			// rather than viewport guesses or disconnecting/reconnecting the row.
			const row = this.librarySection;
			const overlay = this.banner.querySelector(".misty-banner-library");
			if (!overlay || !row.parentNode) return;
			const properties = ["margin-top", "margin-bottom", "position"];
			const saved = properties.map((key) => [key, row.style.getPropertyValue(key), row.style.getPropertyPriority(key)]);
			const update = () => {
				const padding = parseFloat(global.getComputedStyle(overlay).paddingBottom) || 0;
				const height = row.getBoundingClientRect().height;
				const gap = parseFloat(global.getComputedStyle(row.parentNode).rowGap) || 0;
				row.style.setProperty("margin-top", `${-(height + padding + gap)}px`, "important");
				row.style.setProperty("margin-bottom", `${padding}px`, "important");
				row.style.setProperty("position", "relative");
				overlay.style.paddingBottom = `${height + padding}px`;
			};
			// Read the original overlay padding each time, not the space added for logos.
			const refresh = () => { overlay.style.removeProperty("padding-bottom"); update(); };
			const observer = global.ResizeObserver ? new global.ResizeObserver(refresh) : null;
			if (observer) { observer.observe(row); observer.observe(this.banner); }
			global.addEventListener("resize", refresh);
			this.libraryPlacement = { cleanup: () => {
				if (observer) observer.disconnect();
				global.removeEventListener("resize", refresh);
				for (const [key, value, priority] of saved) {
					if (value) row.style.setProperty(key, value, priority);
					else row.style.removeProperty(key);
				}
				overlay.style.removeProperty("padding-bottom");
			} };
			refresh();
		}

		applyLibraryCardFilter() {
			if (!this.librarySection) return;
			const visibleIds = new Set(this.config.visibleLibraryIds);
			this.librarySection.querySelectorAll(".card").forEach((card) => {
				const cardId = getLibraryCardId(card);
				const shouldHide = visibleIds.size > 0 && Boolean(cardId) && !visibleIds.has(cardId);
				card.classList.toggle("misty-library-filtered", shouldHide);
			});
		}

		clearLibraryCardFilter() {
			if (!this.librarySection) return;
			this.librarySection.querySelectorAll(".card").forEach((card) => {
				card.classList.remove("misty-library-filtered");
			});
		}

		restoreLibrarySection() {
			if (!this.librarySection) return;
			this.clearLibraryCardFilter();
			this.librarySection.classList.remove("misty-library-section");
			const placement = this.libraryPlacement;
			if (placement && placement.cleanup) placement.cleanup();
			this.libraryPlacement = null;
		}

		animateLibraryCards() {
			if (!this.librarySection) return;
			const cards = Array.from(this.librarySection.querySelectorAll(".card"))
				.filter((card) => !card.classList.contains("misty-library-filtered"));
			cards.forEach((card, index) => {
				global.setTimeout(() => {
					if (card.isConnected) card.classList.add("misty-banner-library-show");
				}, index * 80);
			});
		}

		activateSlide(index) {
			if (!this.banner) return;
			const items = Array.from(this.banner.querySelectorAll(".misty-banner-item"));
			if (!items.length) return;
			this.activeIndex = ((index % items.length) + items.length) % items.length;
			const body = this.banner.querySelector(".misty-banner-body");
			if (!body) return;
			body.style.left = `${-(this.activeIndex * 100)}%`;
			items.forEach((item, itemIndex) => item.classList.toggle("active", itemIndex === this.activeIndex));
			const activeId = items[this.activeIndex].dataset.itemId;
			this.banner.querySelectorAll(".misty-banner-logo").forEach((logo) => {
				logo.classList.toggle("active", logo.dataset.itemId === activeId);
			});
		}

		startRotation(slideCount) {
			global.clearInterval(this.rotationTimer);
			if (slideCount < 2) return;
			this.rotationTimer = global.setInterval(() => {
				if (!document.hidden && this.isHomeRoute() && this.banner && this.banner.isConnected) {
					this.activateSlide(this.activeIndex + 1);
				}
			}, this.config.rotationIntervalMs);
		}

		showLoading(apiClient) {
			this.hideLoading();
			const loading = document.createElement("div");
			loading.className = "misty-loading";
			const title = document.createElement("h1");
			try {
				const serverName = typeof apiClient.serverName === "function" ? apiClient.serverName() : "Emby";
				title.textContent = typeof serverName === "string" && serverName ? serverName : "Emby";
			} catch (_) {
				title.textContent = "Emby";
			}
			const spinner = document.createElement("div");
			spinner.className = "misty-loading-spinner";
			loading.appendChild(title);
			loading.appendChild(spinner);
			document.body.appendChild(loading);
			global.requestAnimationFrame(() => title.classList.add("active"));
			this.loading = loading;
		}

		hideLoading() {
			if (!this.loading) return;
			const loading = this.loading;
			this.loading = null;
			loading.classList.add("misty-loading-leave");
			global.setTimeout(() => loading.remove(), 300);
		}

		isMobile() {
			return global.matchMedia && global.matchMedia("(max-width: 62.5em)").matches ||
				/Mobi|Android|iPhone|iPad|iPod/i.test(global.navigator && global.navigator.userAgent || "");
		}

		unmount() {
			for (const node of this.heroOffsetElements || []) node.classList.remove("misty-home-hero-offset");
			this.heroOffsetElements = [];
			if (global.document && document.body) document.body.classList.remove("misty-home-hero-active");
			this.mountToken++;
			this.mounting = false;
			global.clearInterval(this.rotationTimer);
			this.rotationTimer = null;
			this.hideLoading();
			this.restoreLibrarySection();
			if (this.banner) this.banner.remove();
			this.banner = null;
			this.apiClient = null;
			this.homeContainer = null;
			this.librarySection = null;
			this.activeIndex = 0;
		}
	}

	const exportsForTests = {
		DEFAULT_CONFIG,
		EmbyCrxHome,
		findLibrarySection,
		getContainerItems,
		getLibraryCardId,
		isHomeRouteValue,
		mergeConfig,
		normalizeIdList,
		sectionContainsLibraries,
	};

	global.EmbyCrxHome = EmbyCrxHome;
	if (typeof module !== "undefined" && module.exports) module.exports = exportsForTests;

	if (global.document && !global.__EMBY_CRX_DISABLE_AUTO_START__) {
		const controller = new EmbyCrxHome(global.EmbyCrxConfig);
		global.EmbyCrxController = controller;
		controller.start();
	}
})(typeof globalThis !== "undefined" ? globalThis : window);
