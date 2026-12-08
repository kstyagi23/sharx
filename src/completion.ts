export const commands = ['add', 'connect', 'list', 'show', 'edit', 'remove', 'rename', 'test', 'doctor', 'exec', 'cp', 'tunnel',
  'mux', 'tags', 'history', 'known-hosts', 'secret', 'vault', 'hook', 'plugin', 'import-ssh-config', 'export-ssh-config',
  'scan', 'team', 'dashboard', 'regpath', 'protocol', 'open', 'completion', 'help', 'version'];
export function completion(shell: string): string {
  const list = commands.join(' ');
  switch (shell) {
    case 'bash': return `# source <(sharx completion bash)
_sharx_complete() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W '${list}' -- "$cur") )
  elif [[ \${COMP_WORDS[1]} == regpath && $COMP_CWORD -eq 2 ]]; then
    COMPREPLY=( $(compgen -W 'add remove' -- "$cur") )
  else
    COMPREPLY=( $(compgen -W "$(sharx complete 2>/dev/null)" -- "$cur") )
  fi
}
complete -F _sharx_complete sharx
`;
    case 'zsh': return `# source <(sharx completion zsh)
_sharx() {
  if (( CURRENT == 2 )); then
    compadd -- ${list}
  elif (( CURRENT == 3 )) && [[ \${words[2]} == regpath ]]; then
    compadd -- add remove
  else
    local -a names
    names=("\${(@f)$(sharx complete 2>/dev/null)}")
    compadd -- "\${names[@]}"
  fi
}
compdef _sharx sharx
`;
    case 'fish': return `# sharx completion fish | source
complete -c sharx -f
complete -c sharx -n '__fish_use_subcommand' -a '${list}'
complete -c sharx -n '__fish_seen_subcommand_from regpath' -a 'add remove'
complete -c sharx -n 'not __fish_use_subcommand; and not __fish_seen_subcommand_from regpath' -a '(sharx complete 2>/dev/null)'
`;
    case 'powershell': return `# sharx completion powershell | Out-String | Invoke-Expression
Register-ArgumentCompleter -Native -CommandName sharx -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $commands = '${list}'.Split(' ')
  $elements = $commandAst.CommandElements
  $items = if ($elements.Count -le 2) { $commands }
    elseif ($elements.Count -eq 3 -and $elements[1].Extent.Text -eq 'regpath') { @('add', 'remove') }
    else { @(sharx complete 2>$null) }
  $items | Where-Object { $_.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_) }
}
`;
    default: throw new Error('Supported shells: bash, zsh, fish, powershell.');
  }
}

export function fuzzyScore(query: string, text: string): number {
  query = query.toLowerCase(); text = text.toLowerCase();
  if (!query) return 0;
  if (text.startsWith(query)) return 1000 - text.length;
  let index = 0, score = 0, last = -1;
  for (let i = 0; i < text.length && index < query.length; i++) {
    if (text[i] === query[index]) { score += last === i - 1 ? 10 : 1; last = i; index++; }
  }
  return index === query.length ? score : -1;
}
