import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Folder, MagnifyingGlass, Warning, X } from "@phosphor-icons/react";
import type { FileContentHit, FileSearchHit } from "../lib/api.ts";
import { InspButton, InspNone, InspNote } from "../inspector/parts.tsx";
import { KIND_BADGE, KIND_LABEL } from "../scm/scmModel.ts";
import { FileGlyph } from "./FileGlyph.tsx";
import type { FileGitDecoration } from "./fileGitDecorations.ts";
import type { FileSearch } from "./useFileSearch.ts";

const ROW = "button[data-search-row]";

/** 命中的字标出来。按原文找而不是先转小写再切：有的字转完长度会变，切出来就错位。 */
function Marked({ text, needle }: { text: string; needle: string }) {
  const parts = text.split(new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi"));
  return <>{parts.map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part))}</>;
}

export function FileSearchField({ search, input, results }: {
  search: FileSearch;
  input: RefObject<HTMLInputElement | null>;
  results: RefObject<HTMLDivElement | null>;
}) {
  // 敲完马上回车时结果多半还在路上：记住这一下，到货了再开，别打开上一批的第一条，也别没反应。
  const enterFor = useRef<string | null>(null);
  const openFirst = () => results.current?.querySelector<HTMLButtonElement>(ROW)?.click();
  useEffect(() => {
    // 这一趟失败了，那下回车就作废：之后刷新成功时不该突然打开一个文件。
    if (search.error) enterFor.current = null;
    if (!search.settled || enterFor.current === null) return;
    const wanted = enterFor.current === search.raw;
    enterFor.current = null;
    if (wanted) openFirst();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 输入法选字用的回车、方向键、Esc 都不是给搜索的。
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && search.raw) {
      event.preventDefault();
      event.stopPropagation();
      search.setRaw("");
    } else if (event.key === "Enter" && search.active) {
      event.preventDefault();
      if (search.settled) openFirst();
      else enterFor.current = search.raw;
    } else if (event.key === "ArrowDown" && search.active) {
      event.preventDefault();
      results.current?.querySelector<HTMLButtonElement>(ROW)?.focus();
    }
  };

  return (
    <div className="file-search">
      <MagnifyingGlass size={13} aria-hidden="true" />
      <input
        ref={input}
        value={search.raw}
        placeholder="搜文件名，? 开头搜内容"
        aria-label="搜索文件"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => search.setRaw(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {search.raw && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => {
            search.setRaw("");
            input.current?.focus();
          }}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function NameRow({ hit, needle, active, decoration, onPick }: {
  hit: FileSearchHit;
  needle: string;
  active: boolean;
  decoration: FileGitDecoration | undefined;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      data-search-row
      className={`file-tree__row${active ? " is-active" : ""}${hit.ignored ? " is-ignored" : ""}`}
      data-git-kind={decoration?.kind}
      aria-label={decoration ? `${hit.path}，${KIND_LABEL[decoration.kind]}` : hit.path}
      onClick={onPick}
    >
      <span className="file-tree__glyph">
        {hit.kind === "dir" ? <Folder size={13} aria-hidden="true" /> : <FileGlyph name={hit.name} />}
      </span>
      <span className="file-search__path">
        <span className="file-tree__name"><Marked text={hit.name} needle={needle} /></span>
        {hit.dir && <span className="file-search__dir"><bdi>{hit.dir}</bdi></span>}
      </span>
      {decoration && (
        <span className="file-tree__git-badge" aria-hidden="true">
          {hit.kind === "dir" ? "●" : KIND_BADGE[decoration.kind]}
        </span>
      )}
    </button>
  );
}

function ContentGroup({ file, needle, onOpenLine }: {
  file: FileContentHit;
  needle: string;
  onOpenLine: (path: string, line: number) => void;
}) {
  return (
    <section className="file-search__group" aria-label={file.path}>
      <div className="file-search__file">
        <span className="file-tree__glyph"><FileGlyph name={file.name} /></span>
        <span className="file-search__path">
          <span className="file-tree__name">{file.name}</span>
          {file.dir && <span className="file-search__dir"><bdi>{file.dir}</bdi></span>}
        </span>
      </div>
      {file.matches.map((match) => (
        <button
          key={match.line}
          type="button"
          data-search-row
          className="file-search__line"
          onClick={() => onOpenLine(file.path, match.line)}
        >
          <span>{match.line}</span>
          <code><Marked text={match.text} needle={needle} /></code>
        </button>
      ))}
    </section>
  );
}

export function FileSearchResults({ search, input, results, gitRepo, activePath, decorations, onPick, onOpenLine }: {
  search: FileSearch;
  input: RefObject<HTMLInputElement | null>;
  results: RefObject<HTMLDivElement | null>;
  gitRepo: boolean;
  activePath: string | null;
  decorations: ReadonlyMap<string, FileGitDecoration>;
  /** 第二个参数是这批结果里的全部文件，查看器据此翻上一个 / 下一个。 */
  onPick: (hit: FileSearchHit, files: readonly string[]) => void;
  onOpenLine: (path: string, line: number) => void;
}) {
  const { memory, result, settled, error } = search;
  // 从「查看」那一格回来：停在离开时的位置。换了查询就从头看。
  const shown = useRef(result?.key);
  useLayoutEffect(() => { if (results.current) results.current.scrollTop = memory.scrollTop; }, [memory, results]);
  useLayoutEffect(() => {
    if (shown.current === result?.key) return;
    shown.current = result?.key;
    memory.scrollTop = 0;
    if (results.current) results.current.scrollTop = 0;
  }, [memory, result?.key, results]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      input.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(ROW)];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && at === 0) input.current?.focus();
    else rows[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  };

  let list: ReactNode = null;
  if (result) {
    const empty = result.mode === "name" ? !result.hits.length : !result.files.length;
    if (empty && settled) {
      list = (
        <InspNone action={(
          <div className="file-search__more">
            {result.mode === "name" && (
              <InspButton size="sm" onClick={() => { search.setRaw(`?${result.needle}`); input.current?.focus(); }}>搜内容</InspButton>
            )}
            {gitRepo && !search.showIgnored && (
              <InspButton size="sm" onClick={() => search.setShowIgnored(true)}>包括被忽略的文件</InspButton>
            )}
          </div>
        )}
        >
          没有找到“{result.needle}”
        </InspNone>
      );
    } else if (result.mode === "name") {
      const files = result.hits.filter((hit) => hit.kind === "file").map((hit) => hit.path);
      list = result.hits.map((hit) => (
        <NameRow
          key={hit.path}
          hit={hit}
          needle={result.needle}
          active={hit.path === activePath}
          decoration={decorations.get(hit.path)}
          onPick={() => onPick(hit, files)}
        />
      ));
    } else {
      list = result.files.map((file) => (
        <ContentGroup key={file.path} file={file} needle={result.needle} onOpenLine={onOpenLine} />
      ));
    }
  }

  return (
    <div
      ref={results}
      className="file-tree__body file-search__results"
      role="region"
      aria-label="搜索结果"
      aria-busy={!settled && !error}
      onKeyDown={onKeyDown}
      onScroll={(event) => { memory.scrollTop = event.currentTarget.scrollTop; }}
    >
      {error && <InspNote tone="bad" icon={<Warning weight="fill" />} role="alert">{error}</InspNote>}
      {!result && !error && <p className="file-tree__hint">正在搜索…</p>}
      {list}
      {result?.more && <p className="file-tree__hint">没有列全，再多敲几个字</p>}
    </div>
  );
}
