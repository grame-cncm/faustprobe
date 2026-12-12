/**
 * `--eval EXPR`: an expression evaluated in the scope of a file (a `.dsp` or
 * a `.lib`), probed instead of its `process`. The file is wrapped in an
 * environment whose members are the expressions, as faust-rs's probe does.
 */

const OPENER = '__faustprobe_env = environment{ ';
const MEMBER = '__faustprobe_eval';

export class EvalProgram {
    readonly exprs: string[];
    private readonly file: string;

    constructor(file: string, exprs: string[]) {
        if (exprs.length === 0) throw new Error('--eval needs an expression');
        this.exprs = exprs.map((expr) => {
            const flat = expr
                .replace(/[\r\n]/g, ' ')
                .trim()
                .replace(/;+$/, '')
                .trimEnd();
            if (flat === '') throw new Error('--eval was given an empty expression');
            return flat;
        });
        this.file = file.trimEnd();
    }

    private fileLines(): number {
        return Math.max(this.file.split('\n').length, 1);
    }

    /** Line of expression `k` in the wrapped source. */
    exprLine(k: number): number {
        return this.fileLines() + 3 * k + 2;
    }

    private environment(): string {
        let source = `${OPENER}${this.file}\n`;
        this.exprs.forEach((expr, k) => {
            source += `${MEMBER}${k} =\n${expr}\n;\n`;
        });
        return source + '};\n';
    }

    /** The program: the expressions side by side. */
    source(): string {
        const members = this.exprs.map((_, k) => `__faustprobe_env.${MEMBER}${k}`);
        return `${this.environment()}process = ${members.join(', ')};\n`;
    }

    /** A program whose outputs are the expressions' output counts. */
    aritySource(): string {
        const members = this.exprs.map((_, k) => `outputs(__faustprobe_env.${MEMBER}${k})`);
        return `${this.environment()}process = ${members.join(', ')};\n`;
    }

    /** The label of each output: the expression, `EXPR[j]` for one of several outputs. */
    labels(arities: number[], outputs: number): string[] {
        if (arities.length !== this.exprs.length || arities.reduce((a, b) => a + b, 0) !== outputs) {
            throw new Error(`--eval: the expressions have [${arities.join(', ')}] outputs and the program ${outputs}`);
        }
        return this.exprs.flatMap((expr, k) =>
            Array.from({ length: arities[k] }, (_, j) => (arities[k] === 1 ? expr : `${expr}[${j}]`))
        );
    }

    /** A compile error of the wrapped source, its lines put back on the expressions. */
    explain(name: string, error: string): string {
        let text = error;
        const notes: string[] = [];
        this.exprs.forEach((expr, k) => {
            const line = this.exprLine(k);
            // libfaust writes `NAME:LINE : ERROR : ...`
            const onExpr = new RegExp(`${escape(name)}:(${line}|${line + 1})\\b`, 'g');
            if (onExpr.test(text)) {
                text = text.replace(onExpr, `<eval ${k}>:1`);
                notes.push(`  = note: <eval ${k}> is \`--eval '${expr}'\`, line ${line} of the source as wrapped`);
            }
        });
        const undefinedSymbol = /undefined symbol : (\S+)/.exec(error)?.[1];
        if (undefinedSymbol) {
            this.exprs.forEach((expr, k) => {
                if (expr.split(/[^A-Za-z0-9_]/).includes(undefinedSymbol)) {
                    notes.push(
                        `  = note: \`${undefinedSymbol}\` is used by <eval ${k}>, \`--eval '${expr}'\`: an expression sees the file's top-level definitions, not those local to a \`with\` block`
                    );
                }
            });
        }
        if (text.includes('__faustprobe_env')) {
            notes.push(`  = note: \`${OPENER.trimEnd()}...\` and \`process = ...\` are the wrapper \`--eval\` puts around the file`);
        }
        return notes.length ? `${text.trimEnd()}\n${notes.join('\n')}` : text;
    }
}

function escape(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A CSV field, quoted when it holds a comma or a quote. */
export function csvField(text: string): string {
    return /[,"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
