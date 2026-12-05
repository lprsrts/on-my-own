// Tab completion for omo in the shell: the commands, their options, and folders where a folder goes. `omo completion
// zsh` or `omo completion bash` prints the script, for the shell to load at its start.

export const SHELLS = ["zsh", "bash"] as const;
export type Shell = (typeof SHELLS)[number];

/** The commands, with what each does, as completion shows them. */
const COMMANDS: [name: string, what: string][] = [
	["record", "what you understand"],
	["history", "your queries and their detours"],
	["folders", "the folders omo keeps a record of"],
	["export", "your whole record as an Obsidian vault"],
	["completion", "the tab completion script for a shell"],
	["help", "what omo takes"],
];

const zsh = `#compdef omo
# omo's tab completion for zsh. Load it from ~/.zshrc, after compinit:  eval "$(omo completion zsh)"
# or save it as _omo in a folder on $fpath:  omo completion zsh > ~/.zsh/completions/_omo
_omo() {
	local context state state_descr line
	typeset -A opt_args
	_arguments -C \\
		'(- *)'{-h,--help}'[what omo takes]' \\
		'(- *)'{-v,--version}"[omo's version]" \\
		'1: :->first' \\
		'*:: :->rest'
	case $state in
		first)
			local -a commands
			commands=(
${COMMANDS.map(([name, what]) => `				'${name}:${what}'`).join("\n")}
			)
			_alternative 'commands:command:_describe -t commands command commands' 'folders:folder to open:_files -/'
			;;
		rest)
			case $line[1] in
				record|history)
					_arguments \\
						'(-f --folder -a --all)'{-f,--folder}'[the folder to tell of]:folder:_files -/' \\
						'(-f --folder -a --all)'{-a,--all}'[every folder]' \\
						'--json[as JSON]'
					;;
				folders) _arguments '--json[as JSON]' ;;
				export) _arguments '--json[as JSON]' '1:place to write the vault:_files -/' ;;
				completion) _arguments '1:shell:(${SHELLS.join(" ")})' ;;
			esac
			;;
	esac
}
if [[ $funcstack[1] == _omo ]]; then
	_omo "$@"
else
	compdef _omo omo
fi
`;

const bash = `# omo's tab completion for bash. Load it from ~/.bashrc:  eval "$(omo completion bash)"
_omo() {
	local cur=\${COMP_WORDS[COMP_CWORD]} prev=\${COMP_WORDS[COMP_CWORD-1]}
	COMPREPLY=()
	if [[ $COMP_CWORD -eq 1 ]]; then
		if [[ $cur == -* ]]; then
			COMPREPLY=($(compgen -W "--help --version" -- "$cur"))
		else
			COMPREPLY=($(compgen -W "${COMMANDS.map(([name]) => name).join(" ")}" -- "$cur") $(compgen -d -- "$cur"))
		fi
		return
	fi
	case $prev in
		-f|--folder) COMPREPLY=($(compgen -d -- "$cur")); return ;;
	esac
	case \${COMP_WORDS[1]} in
		record|history) COMPREPLY=($(compgen -W "--folder --all --json" -- "$cur")) ;;
		folders) COMPREPLY=($(compgen -W "--json" -- "$cur")) ;;
		export)
			if [[ $cur == -* ]]; then COMPREPLY=($(compgen -W "--json" -- "$cur")); else COMPREPLY=($(compgen -d -- "$cur")); fi
			;;
		completion) [[ $COMP_CWORD -eq 2 ]] && COMPREPLY=($(compgen -W "${SHELLS.join(" ")}" -- "$cur")) ;;
	esac
}
complete -o filenames -F _omo omo
`;

/** The completion script for a shell. */
export const completion = (shell: Shell): string => (shell === "zsh" ? zsh : bash);
