import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { useEffect, useMemo } from "react";

import { Pagination } from "@/components/Pagination";
import { SortDropdown } from "@/components/SortDropdown";
import { StackCard } from "@/features/landing/components/StackCard";
import { makeSearchUpdater } from "@/lib/searchParams";
import { usePaginationScroll } from "@/lib/usePaginationScroll";
import { cn } from "@/lib/utils";

const STACKS_PER_PAGE = 9;

type SortOption = "updated" | "upvotes" | "newest" | "price_low" | "price_high";

type LandingStackPreview = {
	_id: string;
	_creationTime: number;
	name: string;
	slug: string;
	oneLiner: string;
	hasUsageComponent: boolean;
	teamSize?: number | null;
	fixedTotal?: {
		amount: number;
		period?: "month" | "year" | "one_time";
	} | null;
	creator: {
		name: string;
		xHandle?: string | null;
		avatarUrl?: string | null;
	};
	tools: Array<{
		_id: string;
		name: string;
		categories: string[];
		iconUrl?: string | null;
		kind: "main" | "misc";
		price: {
			pricingType: string;
			fixed?: {
				currency: string;
				amount: number;
				period: "month" | "year" | "one_time";
			};
		};
		priceKind:
			| "regular"
			| "discounted"
			| "bundle"
			| "usage_based"
			| "sponsored";
		originalTierPrice?: {
			currency: string;
			amount: number;
			period: "month" | "year" | "one_time";
		};
	}>;
	upvoteCount: number;
	isLowQuality?: boolean | null;
	// Newest of authored edits and measured syncs - merged server-side.
	updatedAt: number;
};

type FeedSectionProps = {
	stacks: LandingStackPreview[];
};

type AudienceFilter = "all" | "solo" | "team";

function getCategoryOptions(previewStacks: LandingStackPreview[]) {
	const counts = new Map<string, number>();
	for (const stack of previewStacks) {
		const stackCategories = new Set<string>();
		for (const tool of stack.tools) {
			for (const cat of tool.categories) {
				stackCategories.add(cat);
			}
		}
		for (const cat of stackCategories) {
			counts.set(cat, (counts.get(cat) ?? 0) + 1);
		}
	}

	return [...counts.entries()]
		.sort((left, right) => right[1] - left[1])
		.slice(0, 4)
		.map(([id, count]) => ({
			id,
			label: id.charAt(0).toUpperCase() + id.slice(1),
			count,
		}));
}

function filterPreviewStacks(
	previewStacks: LandingStackPreview[],
	audienceFilter: AudienceFilter,
	toolFilter: string,
	sortOption: SortOption = "upvotes",
) {
	const filtered = previewStacks.filter((stack) => {
		const matchesAudience =
			audienceFilter === "all"
				? true
				: audienceFilter === "solo"
					? !stack.teamSize
					: Boolean(stack.teamSize);

		const matchesTool =
			toolFilter === "all"
				? true
				: stack.tools.some((tool) =>
						tool.categories.some(
							(c) => c.toLowerCase() === toolFilter.toLowerCase(),
						),
					);

		return matchesAudience && matchesTool;
	});

	return filtered.sort((a, b) => {
		switch (sortOption) {
			case "updated":
				return b.updatedAt - a.updatedAt;
			case "upvotes":
				return b.upvoteCount - a.upvoteCount;
			case "newest":
				return b._creationTime - a._creationTime;
			case "price_low":
			case "price_high":
				if (!a.fixedTotal || !b.fixedTotal)
					return Number(!!b.fixedTotal) - Number(!!a.fixedTotal);
				return (
					(a.fixedTotal.amount - b.fixedTotal.amount) *
					(sortOption === "price_low" ? 1 : -1)
				);
			default:
				return 0;
		}
	});
}

const SORT_OPTIONS: { value: SortOption; label: string }[] = [
	{ value: "updated", label: "Last Updated" },
	{ value: "upvotes", label: "Most Upvoted" },
	{ value: "newest", label: "Newest" },
	{ value: "price_low", label: "Price: Low → High" },
	{ value: "price_high", label: "Price: High → Low" },
];

function FeaturedStacksSection({ stacks }: FeedSectionProps) {
	const navigate = useNavigate({ from: "/" });
	const {
		filter: rawFilter,
		sort: rawSort,
		page: rawPage,
	} = useSearch({ from: "/" });
	const toolFilter = rawFilter ?? "all";
	const sortOption = rawSort ?? "updated";
	const page = rawPage ?? 1;
	const setSearch = useMemo(
		() =>
			makeSearchUpdater<{ filter: string; sort: SortOption; page: number }>(
				navigate,
				// resetScroll: false - this section sits below the hero; jumping to
				// the page top on filter/sort/page changes loses the user's place.
				{ resetPageKeys: ["filter", "sort"], resetScroll: false },
			),
		[navigate],
	);
	const { ref: headerRef, scrollToTop } = usePaginationScroll<HTMLDivElement>();
	const goToPage = (nextPage: number) => {
		setSearch({ page: nextPage });
		scrollToTop();
	};

	const visibleStacks = useMemo(
		() => stacks.filter((s) => !s.isLowQuality),
		[stacks],
	);
	const categoryOptions = useMemo(
		() => getCategoryOptions(visibleStacks),
		[visibleStacks],
	);
	const filteredStacks = useMemo(
		() => filterPreviewStacks(visibleStacks, "all", toolFilter, sortOption),
		[visibleStacks, toolFilter, sortOption],
	);

	const totalPages = Math.max(
		1,
		Math.ceil(filteredStacks.length / STACKS_PER_PAGE),
	);
	const safeCurrentPage = Math.min(page, totalPages);
	const paginatedStacks = filteredStacks.slice(
		(safeCurrentPage - 1) * STACKS_PER_PAGE,
		safeCurrentPage * STACKS_PER_PAGE,
	);

	useEffect(() => {
		if (stacks.length > 0 && page > safeCurrentPage)
			setSearch({ page: safeCurrentPage });
	}, [stacks.length, page, safeCurrentPage, setSearch]);

	if (stacks.length === 0) {
		return null;
	}

	const allFilters = [
		{ id: "all", label: "All Stacks", count: visibleStacks.length },
		...categoryOptions,
	];

	return (
		<section className="section-dark py-32 px-6 md:px-16 lg:px-24 relative overflow-hidden border-b border-zinc-300">
			<div className="mx-auto max-w-content py-24">
				{/* Section Header - pagination scroll target, so the heading stays visible */}
				<div
					ref={headerRef}
					className="scroll-mt-20 flex items-baseline gap-4 mb-12 border-b-2 border-stroke-strong pb-4"
				>
					<span className="font-mono text-accent-lime text-xl">/01</span>
					<h2 className="text-4xl md:text-6xl font-bold tracking-tighter uppercase text-fg-primary">
						Featured Stacks
					</h2>
				</div>

				{/* Filter Pills + Sorting */}
				<div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4 mb-12 font-mono text-sm">
					<div className="flex flex-wrap gap-2">
						{allFilters.map((filter) => (
							<button
								key={filter.id}
								type="button"
								onClick={() => setSearch({ filter: filter.id })}
								className={cn(
									"px-4 py-2 uppercase font-bold transition-colors",
									toolFilter === filter.id
										? "bg-accent-lime text-accent-lime-contrast"
										: "bg-bg-canvas text-fg-muted border border-stroke-strong hover:border-accent-lime hover:text-fg-primary",
								)}
							>
								{filter.label} {filter.count && `(${filter.count})`}
							</button>
						))}
					</div>

					{/* Sort Dropdown */}
					<SortDropdown
						options={SORT_OPTIONS}
						value={sortOption}
						onChange={(v) => setSearch({ sort: v })}
					/>
				</div>

				{/* Stack Grid */}
				<div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-8">
					{paginatedStacks.map((stack) => (
						<StackCard key={stack._id} stack={stack} />
					))}
				</div>

				{filteredStacks.length === 0 && (
					<div className="mt-6 border-2 border-dashed border-stroke-subtle px-4 py-8 text-center font-mono text-sm text-fg-muted">
						No stacks match these filters yet.
					</div>
				)}

				<Pagination
					currentPage={safeCurrentPage}
					totalPages={totalPages}
					onPageChange={goToPage}
				/>

				{/* View All Link */}
				<div className="mt-12 flex justify-center">
					<Link
						to="/stacks"
						className="text-fg-muted hover:text-accent-lime font-mono uppercase tracking-widest text-sm flex items-center gap-2 group transition-colors"
					>
						View All Stacks
						<ArrowRight className="size-4 group-hover:translate-x-1 transition-transform" />
					</Link>
				</div>
			</div>
		</section>
	);
}

export { FeaturedStacksSection, SORT_OPTIONS };
export { filterPreviewStacks, getCategoryOptions };
export type {
	FeedSectionProps,
	LandingStackPreview,
	AudienceFilter,
	SortOption,
};
