import marimo

__generated_with = '0.24.2'
app = marimo.App(width='medium', app_title='Prepare ratings dataset')

with app.setup:
    import marimo as mo
    import pandas as pd

    from bulletjournal.datasets import Column, Dataset
    from bulletjournal.runtime import artifacts


@app.cell
def _():
    mo.md("""
    # Prepare ratings dataset

    Keep every title, with nullable integer vote counts and floating-point
    scores. The IMDb identifier domain matches the movie dataset's key.

    **Input:** `ratings`, the raw audience ratings DataFrame.

    **Output:** `ratings`, a typed Dataset with one row per IMDb title.
    """)
    return


@app.cell
def _():
    raw_ratings = artifacts.pull(name='ratings', data_type=pd.DataFrame, description='Raw audience ratings table.')
    return (raw_ratings,)


@app.cell
def _(raw_ratings):
    frame = raw_ratings.astype(
        {
            'imdb_title_id': 'string',
            'weighted_average_vote': 'Float64',
            'total_votes': 'Int64',
            'mean_vote': 'Float64',
            'median_vote': 'Float64',
            'males_allages_avg_vote': 'Float64',
            'males_allages_votes': 'Int64',
            'females_allages_avg_vote': 'Float64',
            'females_allages_votes': 'Int64',
            'us_voters_rating': 'Float64',
            'us_voters_votes': 'Int64',
            'non_us_voters_rating': 'Float64',
            'non_us_voters_votes': 'Int64',
        }
    )
    ratings = Dataset(
        frame,
        primary_key='imdb_title_id',
        columns={'imdb_title_id': Column(str, annotations={'metadata': {'domain': 'imdb:title'}})},
        annotations={'metadata': {'row_description': 'One row per IMDb title, aggregating audience votes.'}},
    )
    artifacts.push(ratings, name='ratings', data_type=Dataset, description='Typed audience ratings dataset.')
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
