"""Optional local helpers. No query, network, shared mutation or acceptance gate.

Amounts stay Decimal. Floats use their round-trip decimal spelling, not hidden
binary digits. Missing/invalid values skip the WHOLE affected measure, never a
partial total. Date strings must be ISO calendar dates (no timezone guessing).
All helpers are optional; use ordinary Python/libraries for anything not covered.
"""
import os

_TRACE_ENABLED = os.environ.get('DM_ANALYSIS_EVALUATION_TRACE') == '1'
if _TRACE_ENABLED:
    from functools import wraps
    from time import perf_counter_ns, time_ns

    _IMPORT_EPOCH = time_ns() // 1_000_000
    _IMPORT_STARTED = perf_counter_ns()

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, DecimalException, InvalidOperation, localcontext
import json
import math
import stat

_FUNCTIONS = {'summarize', 'compare', 'chart', 'render_reply', 'check'}
_REASONS = {'unsupported_input', 'missing_measure', 'non_numeric', 'all_null',
            'missing_date', 'invalid_date', 'invalid_group', 'group_limit',
            'zero_total', 'zero_baseline', 'date_gap', 'backend_unavailable',
            'unsupported_chart', 'output_error'}
_CATEGORIES = {'change', 'comparison', 'distribution', 'ranking', 'funnel', 'forecast', 'other'}


def _event(kind, value):
    """Best-effort fixed-enum event, never data/column names or exception text."""
    allowed = {'use': _FUNCTIONS, 'skip': _REASONS, 'custom': _CATEGORIES}
    if value not in allowed.get(kind, set()):
        return
    _write_audit({kind: value})


def _write_audit(event):
    path = os.environ.get('DM_ANALYSIS_AUDIT_FILE')
    if not path:
        return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return
            os.write(fd, (json.dumps(event) + '\n').encode())
        finally:
            os.close(fd)
    except OSError:
        pass  # Diagnostics must never turn an otherwise valid task into failure.


def _trace_finished(tool, epoch, started, status, function=None):
    event = {'tool': tool, 'started': epoch, 'elapsedMs': (perf_counter_ns() - started) // 1_000_000,
             'status': status}
    if function:
        event['function'] = function
    _write_audit({'trace': event})


def _trace_function(function):
    if not _TRACE_ENABLED:
        return function

    @wraps(function)
    def observed(*args, **kwargs):
        epoch, started = time_ns() // 1_000_000, perf_counter_ns()
        status = 'failed'
        try:
            result = function(*args, **kwargs)
            status = 'skipped' if isinstance(result, dict) and result.get('skipped') else 'completed'
            return result
        finally:
            _trace_finished('helper_function', epoch, started, status, function.__name__)

    return observed


def record_custom(category='other'):
    """Optional model self-report, not proof of all custom code or its necessity."""
    _event('custom', category if isinstance(category, str) and category in _CATEGORIES else 'other')


def _skip(result, feature, code, column=None):
    result['skipped'].append({'feature': feature, 'code': code,
                              **({'column': column} if column is not None else {})})
    _event('skip', code)


def _number(value):
    if isinstance(value, bool) or value is None or not isinstance(value, (str, int, float, Decimal)):
        raise ValueError('non_numeric')
    result = Decimal(str(value))
    if not result.is_finite():
        raise ValueError('non_numeric')
    return result


def _columns(value):
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, (list, tuple)) or any(not isinstance(v, str) or not v for v in values):
        raise ValueError('unsupported_input')
    return list(dict.fromkeys(values))


def _rows(value):
    if not isinstance(value, (list, tuple)) or any(type(row) is not dict for row in value):
        raise ValueError('unsupported_input')
    return value


def _precision(values):
    # Covers mixed decimal scales and carry digits; do not silently round sums.
    needed = max((v.adjusted() + 1 for v in values), default=1) + max(0, max((-v.as_tuple().exponent for v in values), default=0))
    needed = max(80, needed + len(str(max(1, len(values)))) + 10)
    if needed > 4096:
        raise ValueError('unsupported_input')  # optional helper capacity, not a task gate
    return needed


def _percent(numerator, denominator):
    return (numerator / denominator * 100).quantize(Decimal('0.0001'))


@_trace_function
def summarize(rows, measures, date_col=None, group_by=None, top_n=None, max_groups=None, rank_by=None,
              shares=False, changes=False, calendar=False, period=None, start=None, end=None, year_over_year=False):
    """Exact totals and explicitly requested grouping/calendar analysis.

    top_n is applied only with an explicitly supplied rank_by measure.
    With period=None dates are observed days without filling. An explicit period
    (hour/day/week/month) fills missing buckets inside inclusive bounds. Weekday
    means Monday-Friday, not a regional working-day/holiday calendar.
    """
    _event('use', 'summarize')
    result = {'totals': {}, 'groups': [], 'daily': [], 'calendar': {}, 'skipped': [], 'warnings': []}
    try:
        rows, measures = _rows(rows), _columns(measures)
    except ValueError:
        _skip(result, 'summary', 'unsupported_input')
        return result
    with localcontext() as context:
        context.prec = 80
        values = {}
        for name in measures:
            raw = [row.get(name) for row in rows]
            if any(name not in row for row in rows):
                _skip(result, 'measure', 'missing_measure', name)
                continue
            if not raw or all(v is None for v in raw):
                _skip(result, 'measure', 'all_null', name)
                continue
            try:
                numbers = [_number(v) for v in raw]
                context.prec = max(context.prec, _precision(numbers))
                total = sum(numbers, Decimal(0))
            except (ValueError, DecimalException) as error:
                code = 'unsupported_input' if isinstance(error, ValueError) and str(error) == 'unsupported_input' else 'non_numeric'
                _skip(result, 'measure', code, name)
                continue
            values[name] = numbers
            if any(isinstance(v, float) for v in raw):
                result['warnings'].append({'code': 'float_decimal_spelling', 'column': name})
            result['totals'][name] = total
        if group_by is not None:
            try:
                columns = _columns(group_by)
                if not columns or any(any(c not in row for c in columns) for row in rows):
                    raise ValueError('invalid_group')
                groups = defaultdict(list)
                for index, row in enumerate(rows):
                    dimensions = tuple(row[c] for c in columns)
                    if any(not isinstance(v, (str, int, float, bool, type(None)))
                           or isinstance(v, float) and not math.isfinite(v) for v in dimensions):
                        raise ValueError('invalid_group')
                    key = tuple((type(v).__name__, v) for v in dimensions)
                    groups[key].append(index)
                if max_groups is not None:
                    if type(max_groups) is not int or max_groups < 1:
                        raise ValueError('invalid_group')
                    if len(groups) > max_groups:
                        raise ValueError('group_limit')
                buckets = [{'group': dict(zip(columns, (value for _, value in key))), 'is_other': False,
                            'totals': {m: sum((v[i] for i in indices), Decimal(0)) for m, v in values.items()}}
                           for key, indices in groups.items()]
                if top_n is not None:
                    if type(top_n) is not int or top_n < 1 or not isinstance(rank_by, str) or rank_by not in values:
                        raise ValueError('invalid_group')
                    buckets.sort(key=lambda bucket: (-bucket['totals'][rank_by], tuple(str(bucket['group'][c]) for c in columns)))
                    if len(buckets) > top_n:
                        others = buckets[top_n:]
                        buckets = buckets[:top_n] + [{'group': {}, 'is_other': True,
                            'totals': {m: sum((b['totals'][m] for b in others), Decimal(0)) for m in values}}]
                for bucket in buckets if shares else []:
                    bucket['shares_pct'] = {m: _percent(v, result['totals'][m]) if result['totals'][m] else None
                                            for m, v in bucket['totals'].items()}
                result['groups'] = buckets
                if shares and any(not total for total in result['totals'].values()):
                    _skip(result, 'shares_pct', 'zero_total')
            except (ValueError, TypeError, InvalidOperation) as error:
                _skip(result, 'groups', str(error) if str(error) in _REASONS else 'invalid_group')
        if period is not None:
            _period_summary(result, rows, measures, values, date_col, period, start, end, changes, year_over_year)
        elif date_col is not None:
            try:
                if not isinstance(date_col, str) or any(date_col not in row for row in rows):
                    raise ValueError('missing_date')
                days = []
                for row in rows:
                    value = row[date_col]
                    # Datetimes need an explicit upstream timezone/day decision.
                    if type(value) is date:
                        days.append(value)
                    elif isinstance(value, str) and len(value) == 10 and value[4] == '-' and value[7] == '-':
                        days.append(date.fromisoformat(value))
                    else:
                        raise ValueError('invalid_date')
                by_day = defaultdict(list)
                for index, day in enumerate(days):
                    by_day[day].append(index)
                prior = None
                for day, indices in sorted(by_day.items()):
                    total = {m: sum((v[i] for i in indices), Decimal(0)) for m, v in values.items()}
                    day_changes = {}
                    if changes and prior is not None:
                        if (day - prior[0]).days != 1:
                            _skip(result, 'daily_change', 'date_gap')
                        else:
                            for m, value in total.items():
                                baseline = prior[1][m]
                                day_changes[m] = _percent(value - baseline, baseline) if baseline else None
                                if not baseline:
                                    _skip(result, 'daily_change', 'zero_baseline', m)
                    result['daily'].append({'date': day.isoformat(), 'totals': total, 'change_pct': day_changes})
                    prior = day, total
                for label, weekend in ([('weekday', False), ('weekend', True)] if calendar else []):
                    selected = [item for item in result['daily'] if (date.fromisoformat(item['date']).weekday() >= 5) == weekend]
                    total = {m: sum((item['totals'][m] for item in selected), Decimal(0)) for m in values}
                    result['calendar'][label] = {'observed_days': len(selected), 'totals': total,
                        'mean_per_observed_day': {m: v / len(selected) if selected else None for m, v in total.items()}}
            except (ValueError, TypeError) as error:
                _skip(result, 'dates', str(error) if str(error) in _REASONS else 'invalid_date')
    return result


@_trace_function
def compare(current, previous):
    """Exact difference and percent change; zero baseline has no percentage."""
    _event('use', 'compare')
    try:
        current, previous = _number(current), _number(previous)
        with localcontext() as context:
            context.prec = _precision([current, previous])
            difference = current - previous
            return {'difference': difference, 'change_pct': _percent(difference, previous) if previous else None,
                    'status': 'ok' if previous else 'zero_baseline'}
    except (ValueError, DecimalException):
        _event('skip', 'non_numeric')
        return {'difference': None, 'change_pct': None, 'status': 'non_numeric'}


def _timestamp(value):
    if type(value) is date:
        return datetime.combine(value, datetime.min.time())
    if not isinstance(value, (str, datetime)): raise ValueError('invalid_date')
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(value.replace('Z', '+00:00'))
    # Explicit offsets are normalized to UTC; naive calendar values stay naive.
    return parsed.astimezone(timezone.utc).replace(tzinfo=None) if parsed.tzinfo else parsed


def _bucket(value, period):
    value = value.replace(minute=0, second=0, microsecond=0)
    if period == 'hour': return value
    value = value.replace(hour=0)
    if period == 'week': return value - timedelta(days=value.weekday())
    if period == 'month': return value.replace(day=1)
    return value


def _next_bucket(value, period):
    if period == 'month': return value.replace(year=value.year + (value.month == 12), month=value.month % 12 + 1)
    return value + timedelta(hours=1) if period == 'hour' else value + timedelta(days=7 if period == 'week' else 1)


def _period_summary(result, rows, measures, values, date_col, period, start, end, changes, year_over_year):
    """Aggregate once through summarize; explicit bounds are inclusive buckets.

    Missing buckets inside the requested/observed range are zeros. Year-over-year
    means same calendar date/hour/month; weeks use 52 weeks (same weekday).
    Feb 29 without a prior-year counterpart is explicitly unavailable.
    """
    result['periods'] = []
    try:
        if period not in ('hour', 'day', 'week', 'month') or not isinstance(date_col, str):
            raise ValueError('invalid_date')
        stamps = [_timestamp(row[date_col]) for row in rows]
        buckets = defaultdict(list)
        for index, stamp in enumerate(stamps): buckets[_bucket(stamp, period)].append(index)
        first = _bucket(_timestamp(start), period) if start is not None else min(buckets, default=None)
        last = _bucket(_timestamp(end), period) if end is not None else max(buckets, default=None)
        if first is None or last is None: return
        if first > last: raise ValueError('invalid_date')
        series = {}; cursor = first
        while cursor <= last:
            if len(series) >= 100000: raise ValueError('unsupported_input')
            series[cursor] = {m: sum((numbers[i] for i in buckets[cursor]), Decimal(0)) for m, numbers in values.items()}
            if not rows: series[cursor] = {m: Decimal(0) for m in measures}
            if cursor == last: break
            cursor = _next_bucket(cursor, period)
        # Reuse the same complete-measure selection; do not manufacture values
        # for a malformed column or silently aggregate a partial measure.
        baselines = {stamp: {m: sum((numbers[i] for i in indices), Decimal(0)) for m, numbers in values.items()} for stamp, indices in buckets.items()}
        baselines.update(series)
        previous = None
        for stamp, totals in series.items():
            item = {'date': stamp.isoformat(timespec='hours') if period == 'hour' else stamp.date().isoformat(), 'totals': totals}
            if changes:
                item['comparison'] = {m: compare(v, previous[m]) for m, v in totals.items()} if previous is not None else {}
            if year_over_year:
                try: prior = stamp - timedelta(weeks=52) if period == 'week' else stamp.replace(year=stamp.year - 1)
                except ValueError: prior = None
                item['year_over_year'] = {m: compare(v, baselines[prior][m]) if prior in baselines else
                    {'difference': None, 'change_pct': None, 'status': 'missing_baseline'} for m, v in totals.items()}
            result['periods'].append(item); previous = totals
    except (KeyError, TypeError, ValueError, OverflowError):
        result['periods'] = []
        _skip(result, 'periods', 'invalid_date')


def _json(value):
    """JSON with exact Decimal tokens, including in native chart data."""
    if isinstance(value, Decimal): return str(value) if value.is_finite() else 'null'
    if isinstance(value, dict): return '{' + ','.join(json.dumps(str(k), ensure_ascii=False) + ':' + _json(v) for k, v in value.items()) + '}'
    if isinstance(value, (list, tuple)): return '[' + ','.join(map(_json, value)) + ']'
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _chart_number(token):
    amount = Decimal(token)
    floating = float(amount)
    if not math.isfinite(floating):
        raise ValueError('non_numeric')
    return int(amount) if amount == amount.to_integral_value() else floating


def _chart_json(result):
    if not isinstance(result, dict) or not isinstance(result.get('spec'), dict):
        return _json(result)
    rendered = _json(result['spec'])
    exact = result.get('spec_json')
    # Compare serialized specs so a change such as 1 to true is visible.
    if isinstance(exact, str):
        try:
            if _json(json.loads(exact, parse_float=_chart_number)) == rendered:
                return exact
        except (ValueError, DecimalException):
            pass
    return rendered


@_trace_function
def chart(rows, x, y, path=None, kind='line', title=None, xlabel=None, ylabel=None, format='image'):
    """Small matplotlib convenience; all other charts remain ordinary Python."""
    _event('use', 'chart')
    result = {'path': None, 'skipped': [], 'warnings': []}
    if kind not in ('line', 'bar'):
        _skip(result, 'chart', 'unsupported_chart')
        return result
    try:
        rows, columns = _rows(rows), _columns(y)
        xs = [row[x] for row in rows]
        ys = [[float(_number(row[c])) for row in rows] for c in columns]
        if not columns or any(not math.isfinite(v) for series in ys for v in series):
            raise ValueError('non_numeric')
    except (KeyError, TypeError, ValueError, InvalidOperation):
        _skip(result, 'chart', 'unsupported_input')
        return result
    if format == 'vega-lite':
        # Native data remains long-form; generated dimension/metric/value names
        # avoid collisions with arbitrary input column names.
        result['spec'] = {'data': {'values': [{'dimension': str(row[x]), 'metric': name, 'value': _number(row[name])}
                                             for row in rows for name in columns]},
                          'mark': kind, 'encoding': {'x': {'field': 'dimension', 'type': 'ordinal', 'title': xlabel or x},
                          'y': {'field': 'value', 'type': 'quantitative', 'title': ylabel or ''},
                          'color': {'field': 'metric', 'type': 'nominal', 'title': ''}}}
        if title: result['spec']['title'] = str(title)
        result['spec_json'] = _json(result['spec'])
        result['spec'] = json.loads(result['spec_json'], parse_float=_chart_number)
        return result
    if format != 'image' or path is None:
        _skip(result, 'chart', 'unsupported_chart'); return result
    try:
        from matplotlib.figure import Figure
        from matplotlib.backends.backend_agg import FigureCanvasAgg
    except ImportError:
        _skip(result, 'chart', 'backend_unavailable')
        return result
    try:
        figure = Figure(figsize=(9, 4.5), layout='constrained')
        FigureCanvasAgg(figure)
        axes = figure.subplots()
        for name, values in zip(columns, ys):
            if kind == 'line':
                axes.plot(xs, values, label=name)
            else:
                # Generic grouped bars; no business series or metric count limit.
                width = 0.8 / len(columns)
                offset = (columns.index(name) - (len(columns) - 1) / 2) * width
                axes.bar([i + offset for i in range(len(xs))], values, width=width, label=name)
                axes.set_xticks(range(len(xs)), [str(value) for value in xs])
        axes.set(title=title or '', xlabel=xlabel or x, ylabel=ylabel or '')
        axes.legend()
        figure.savefig(path)
        result['path'] = os.fspath(path)
    except (ValueError, TypeError, OSError):
        _skip(result, 'chart', 'output_error')
    return result


@_trace_function
def render_reply(title='', scope='', rows=(), columns=None, method=(), evidence=None, conclusions='', excel_path=None, chart_spec=None):
    """Return editable Markdown and echo it to stdout as ordinary execution output."""
    _event('use', 'render_reply')
    def cell(value):
        return str(value).replace('\\', '\\\\').replace('|', '\\|').replace('\n', ' ')
    try:
        rows = _rows(rows)
        columns = _columns(columns if columns is not None else (list(rows[0]) if rows else []))
        evidence = evidence if isinstance(evidence, dict) else {}
        labels = [c + ('【' + evidence[c] + '】' if evidence.get(c) in ('实测', '推算') else '') for c in columns]
        table = ['| ' + ' | '.join(map(cell, labels)) + ' |', '| ' + ' | '.join('---' for _ in columns) + ' |'] if columns else []
        table += ['| ' + ' | '.join(cell(row.get(c, '')) for c in columns) + ' |' for row in rows] if columns else []
        methods = [method] if isinstance(method, str) else method if isinstance(method, (list, tuple)) else []
        rendered = '\n\n'.join(part for part in [('# ' + str(title)) if title else '', str(scope), '\n'.join(table),
            str(conclusions), ('我是怎么算的\n' + '\n'.join('- ' + str(v) for v in methods)) if methods else ''] if part)
        if chart_spec is not None:
            rendered += '\n\n```vega-lite\n' + _chart_json(chart_spec) + '\n```'
        if excel_path is not None:
            # openpyxl initializes MIME types at import. Task-local Excel output
            # needs only built-ins, not host web-server configuration files.
            import mimetypes
            knownfiles = mimetypes.knownfiles
            try:
                mimetypes.knownfiles = []
                from openpyxl import Workbook
            finally:
                mimetypes.knownfiles = knownfiles
            workbook = Workbook(); sheet = workbook.active
            sheet.append(columns)
            for row in rows:
                cells = [row.get(c) for c in columns]
                # Excel numeric cells carry at most 15 significant digits.
                # Keep larger exact numbers as text instead of changing them.
                sheet.append([str(v) if (isinstance(v, Decimal) or type(v) is int) and len(_number(v).as_tuple().digits) > 15 else v for v in cells])
            # Source text must remain text, never become an Excel formula.
            for cells in sheet.iter_rows():
                for cell in cells:
                    if isinstance(cell.value, str): cell.data_type = 's'
            workbook.save(excel_path)
        if rendered:
            try: print(rendered)
            except (OSError, ValueError): pass  # Optional echo must not reject a valid report.
        return rendered
    except (ValueError, TypeError, OSError, ImportError):
        _event('skip', 'unsupported_input')
        return ''  # Caller can render any other representation normally.


@_trace_function
def check(rows, totals=None, share_columns=(), expected_rows=None, tolerance='0.01'):
    """Advisory only; choose rules explicitly, never infer grain/count semantics."""
    _event('use', 'check')
    warnings = []
    try:
        rows = _rows(rows)
        tolerance = abs(_number(tolerance))
        if expected_rows is not None and len(rows) != expected_rows:
            warnings.append({'code': 'row_count_mismatch'})
        with localcontext() as context:
            context.prec = 80
            for column, expected in (totals or {}).items():
                try:
                    numbers = [_number(row[column]) for row in rows]
                    expected = _number(expected)
                    context.prec = max(context.prec, _precision(numbers + [expected]))
                    actual = sum(numbers, Decimal(0))
                    if abs(actual - expected) > tolerance:
                        warnings.append({'code': 'total_mismatch', 'column': column})
                except (ValueError, TypeError, KeyError, DecimalException):
                    warnings.append({'code': 'unsupported_input', 'column': column})
                    _event('skip', 'unsupported_input')
            for column in _columns(share_columns):
                try:
                    numbers = [_number(row[column]) for row in rows]
                    context.prec = max(context.prec, _precision(numbers))
                    actual = sum(numbers, Decimal(0))
                    if abs(actual - 100) > tolerance:
                        warnings.append({'code': 'share_sum_mismatch', 'column': column})
                except (ValueError, TypeError, KeyError, DecimalException):
                    warnings.append({'code': 'unsupported_input', 'column': column})
                    _event('skip', 'unsupported_input')
    except (ValueError, TypeError, KeyError, AttributeError, DecimalException):
        warnings.append({'code': 'unsupported_input'})
        _event('skip', 'unsupported_input')
    return {'warnings': warnings}


if _TRACE_ENABLED:
    _trace_finished('import_helper', _IMPORT_EPOCH, _IMPORT_STARTED, 'completed')
