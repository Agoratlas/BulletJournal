import marimo

__generated_with = '0.24.2'
app = marimo.App(width='medium', app_title='Typed dataset example')

with app.setup:
    import marimo as mo
    import pandas as pd

    from bulletjournal.datasets import Column, Dataset
    from bulletjournal.runtime import artifacts, assets


@app.cell
def _():
    mo.md("""
    # Typed dataset example

    Create a small described table and preserve its description while filtering.

    **Inputs:** None.

    **Outputs:** `readings`, a Dataset with a string row key and numeric readings.
    """)
    return


@app.cell
def _():
    frame = pd.DataFrame(
        {
            'reading_id': pd.Series(['a', 'b', 'c'], dtype='string'),
            'value': pd.Series([1.5, None, 3.0], dtype='Float64'),
        }
    )
    readings = Dataset(
        frame,
        primary_key='reading_id',
        columns={'value': Column(float, annotations={'metadata': {'unit': 'example units'}})},
        annotations={'metadata': {'row_label': {'singular': 'reading', 'plural': 'readings'}}},
    )
    retained = readings.with_df(readings.df[readings.df['value'].notna()].copy())
    return (retained,)


@app.cell
def _(retained):
    artifacts.push(retained, name='readings', data_type=Dataset, description='Non-missing example readings.')
    assets.push(assets.DataFrame(retained.df), name='table', title='Example readings')
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
