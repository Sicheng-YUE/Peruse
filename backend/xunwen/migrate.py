from pathlib import Path

from alembic import command
from alembic.config import Config

from .config import Settings
from .db import make_engine


def migrate(settings: Settings):
    config = Config()
    config.set_main_option(
        "script_location",
        str(Path(__file__).resolve().parents[1] / "migrations").replace("%", "%%"),
    )
    engine = make_engine(settings.data_dir)
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
    finally:
        engine.dispose()


if __name__ == "__main__":
    migrate(Settings.from_env())
