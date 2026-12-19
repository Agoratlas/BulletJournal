import marimo

__generated_with = '0.24.2'
app = marimo.App(width='medium', app_title='Prepare movie dataset')

with app.setup:
    from datetime import datetime

    import marimo as mo
    import pandas as pd

    from bulletjournal.datasets import Column, Dataset
    from bulletjournal.runtime import artifacts, assets


@app.cell
def _():
    mo.md("""
    # Prepare movie dataset

    Assign each movie an IMDb primary key and type its release date, runtime,
    counts, and multi-value columns. Year-only release dates stay missing in
    `date_published`; `year` still records the release year.

    **Input:** `movies`, the raw movie DataFrame.

    **Output:** `movies`, a typed Dataset with one row per IMDb title.
    """)
    return


@app.cell
def _():
    raw_movies = artifacts.pull(name='movies', data_type=pd.DataFrame, description='Raw movie table.')
    return (raw_movies,)


@app.cell
def _(raw_movies):
    list_columns = ['genre', 'country', 'language', 'director', 'writer']
    frame = raw_movies.astype(
        {
            'imdb_title_id': 'string',
            'title': 'string',
            'year': 'Int64',
            'duration': 'Int64',
            'production_company': 'string',
            'avg_vote': 'Float64',
            'votes': 'Int64',
            'budget': 'string',
            'usa_gross_income': 'string',
            'worlwide_gross_income': 'string',
            'metascore': 'Int64',
            'reviews_from_users': 'Int64',
            'reviews_from_critics': 'Int64',
        }
    )
    release_dates = frame['date_published'].astype('string')
    exact_dates = release_dates.where(release_dates.str.fullmatch(r'\d{4}-\d{2}-\d{2}', na=False))
    frame['date_published'] = pd.to_datetime(exact_dates, format='%Y-%m-%d', errors='coerce', utc=True)
    for _column in list_columns:
        frame[_column] = frame[_column].astype('string').str.strip().str.split(r'\s*,\s*').astype(object)

    movies = Dataset(
        frame,
        primary_key='imdb_title_id',
        columns={
            'imdb_title_id': Column(str, annotations={'metadata': {'domain': 'imdb:title'}}),
            'date_published': Column(datetime),
            'duration': Column(int, annotations={'metadata': {'unit': 'minutes'}}),
            **{name: Column(list[str]) for name in list_columns},
        },
        annotations={'metadata': {'row_description': 'One row per IMDb movie title.'}},
    )
    return (movies,)


@app.cell
def _(movies):
    artifacts.push(movies, name='movies', data_type=Dataset, description='Typed movie dataset.')

    # Range bounds are inclusive; the first matching rule wins at 5.0, 6.0, and 6.5.
    vote_bands = [
        (None, 5.0, '#ef4444'),  # Red: up to 5.0
        (6.0, 6.5, '#eab308'),  # Yellow: 6.0 through 6.5
        (5.0, 6.0, '#f97316'),  # Orange: between 5.0 and 6.0
        (6.5, None, '#22c55e'),  # Green: above 6.5
    ]
    assets.push(
        assets.DataFrame(
            movies.df[['imdb_title_id', 'title', 'year', 'date_published', 'duration', 'avg_vote', 'votes']],
            highlights=[
                {'kind': 'range', 'column': 'avg_vote', 'lower': lower, 'upper': upper, 'highlight_color': color}
                for lower, upper, color in vote_bands
            ],
        ),
        name='movie_dataset',
        title='Prepared movies',
    )
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
